/**
 * Pure half of the cross-session pass in `profile.mjs`: which throwaway
 * scripts a session wrote, what each one does, and which earlier sessions —
 * or which committed script — already did the same thing.
 *
 * A session judged alone cannot see that a screenshot loop, a PDF fetcher or
 * a database helper it wrote by hand is the twentieth of its kind: each copy
 * is cheap, so no single session's retro ever proposes the shared script.
 * The transcripts on disk hold every earlier session's scripts, so the
 * profile compares against them.
 *
 * What counts as a throwaway script (`extractScripts`):
 *   - a `Write` of a code file into a temporary place (scratchpad, /tmp,
 *     $TMPDIR, /var/folders);
 *   - a Bash heredoc written to such a file (`cat > "$TMPDIR/x.mjs" <<'EOF'`);
 *   - an inline interpreter body: `node -e '…'`, `python3 -c '…'`, or a
 *     heredoc fed straight to node / python / deno / bash.
 * Bodies under `MIN_BODY_CHARS` are one-liners, not scripts, and are skipped.
 *
 * Two scripts are "the same kind" when they do the same things, not when
 * they share a file name — names drift (`capture-copy3.js`) and hand-written
 * helpers differ. `scriptTokens` reduces a body to what it calls: method and
 * function calls (minus the helpers it declares itself), imported modules,
 * command-line tools, URL hosts with the port dropped (every checkout has its
 * own), the project's folders it names, and for SQL the tables it touches. Tokens are then
 * weighted by rarity across sessions (`buildIdf`), so `map` and `push` count
 * for nothing and `setViewportSize` counts for a lot; a token seen in only
 * one session cannot match anything and is dropped, so a script's private
 * names do not dilute its similarity.
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';

import { SCRIPT_EXTENSIONS } from '../../lib/defaults.mjs';

export const MIN_BODY_CHARS = 300;
export const DEFAULT_THRESHOLD = 0.45;
export const DEFAULT_COMMITTED_THRESHOLD = 0.6;

const CODE_EXT = /\.(?:mjs|cjs|js|ts|py|sh|sql)$/i;
const TEMP_PATH = /(?:\/scratchpad\/|^\/tmp\/|^\/private\/tmp\/|\$\{?TMPDIR\}?|^\/var\/folders\/|^\/private\/var\/folders\/)/;

const basenameOf = (p) => String(p).replace(/["']/g, '').split('/').pop();

/**
 * The scripts one tool call wrote or ran. `call` is `{ name, input }` as in
 * a transcript's tool_use block. Returns `[{ name, kind, body }]`, where
 * `kind` is `file` (written to a temporary path) or `inline`.
 */
export function extractScripts(call) {
  const i = call?.input ?? {};
  const out = [];
  if (call?.name === 'Write') {
    const path = String(i.file_path ?? '');
    if (CODE_EXT.test(path) && TEMP_PATH.test(path) && String(i.content ?? '').length >= MIN_BODY_CHARS) {
      out.push({ name: basenameOf(path), kind: 'file', body: String(i.content) });
    }
    return out;
  }
  if (call?.name !== 'Bash') return out;
  const cmd = String(i.command ?? '');

  // Heredocs: the text before `<<` on the same line says where the body goes.
  const heredoc = /<<-?\s*(['"]?)([A-Za-z_][\w]*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g;
  let m;
  while ((m = heredoc.exec(cmd))) {
    const lineStart = cmd.lastIndexOf('\n', m.index) + 1;
    const prefix = cmd.slice(lineStart, m.index);
    const body = m[3];
    if (body.length < MIN_BODY_CHARS) continue;
    const target = prefix.match(/\bcat\s*>>?\s*("?)([^"\s]+)\1\s*$/) ?? prefix.match(/\btee\s+("?)([^"\s]+)\1\s*$/);
    if (target) {
      if (CODE_EXT.test(target[2]) && TEMP_PATH.test(target[2])) out.push({ name: basenameOf(target[2]), kind: 'file', body });
      continue;
    }
    const interp = prefix.match(/\b(node|python3?|deno|bash|sh|zsh|psql)\b/);
    if (interp) out.push({ name: `${interp[1]} heredoc`, kind: 'inline', body });
  }

  // `node -e '…'` / `python3 -c "…"`: the body runs to the last matching quote.
  const flag = /\b(node|python3?)\b[^\n|;&]*?\s-(?:e|c|-eval)\s+(['"])/g;
  while ((m = flag.exec(cmd))) {
    const start = m.index + m[0].length;
    const end = cmd.lastIndexOf(m[2]);
    if (end <= start) continue;
    const body = cmd.slice(start, end);
    if (body.length >= MIN_BODY_CHARS) out.push({ name: `${m[1]} ${m[1] === 'node' ? '-e' : '-c'}`, kind: 'inline', body });
  }
  return out;
}

/**
 * Calls that say nothing about what a script is for: syntax that looks like a
 * call, and the language's own string, collection, JSON, file and process
 * plumbing. A script made only of these (read a file, regex it, write it
 * back) is ordinary work, not a tool someone keeps rewriting, and two such
 * scripts must not match on them.
 */
const GENERIC_CALLS = new Set(
  `if for while switch catch function return typeof await async new super elif and or not
  print len range str int float bool dict list set tuple open sorted isinstance enumerate zip type
  require import resolve reject then finally all allSettled race
  log error warn info debug dir table assert exit cwd argv env
  readFileSync writeFileSync appendFileSync existsSync readdirSync statSync lstatSync mkdirSync rmSync unlinkSync renameSync copyFileSync
  readFile writeFile readdir stat mkdir rm unlink rename copyFile join resolve dirname basename extname relative normalize
  parse stringify keys values entries assign freeze fromEntries create defineProperty
  map filter reduce forEach find findIndex findLast some every includes indexOf lastIndexOf push pop shift unshift splice slice
  concat reverse sort flat flatMap fill at from isArray of keys
  has get set add delete clear size
  split replace replaceAll trim trimStart trimEnd match matchAll test exec search substring substr charAt charCodeAt
  startsWith endsWith padStart padEnd repeat toLowerCase toUpperCase localeCompare normalize toString toFixed valueOf
  String Number Boolean Array Object Set Map RegExp Error Date Math JSON Promise Symbol BigInt URL
  parseInt parseFloat isNaN isFinite round floor ceil max min abs pow sqrt random now toISOString getTime
  setTimeout clearTimeout setInterval encodeURIComponent decodeURIComponent
  strip lstrip rstrip lower upper format append extend items update loads dumps load dump findall sub compile
  group groups readlines read write close splitlines encode decode exists makedirs listdir walk glob startswith endswith`.split(/\s+/),
);

/**
 * Modules every script imports; they say nothing about its purpose either.
 * Nor does a relative import (`./lib.mjs`), which names a file only beside
 * its importer — and turns a patch script that pastes code into a committed
 * file into a lookalike of that file.
 */
const GENERIC_MODULES = new Set(['fs', 'fs/promises', 'path', 'os', 'url', 'util', 'child_process', 'process', 'sys', 're', 'json', 'pathlib', 'subprocess', 'collections', 'datetime', 'glob', 'itertools', 'functools']);

/**
 * What a script body does, as a set of tokens: `call:`, `mod:`, `cli:`,
 * `host:`, `path:` and (for SQL) `table:`.
 *
 * `path:<dir>` names a folder of the project the script touches. A path-like
 * string counts when it is repo-relative, or absolute under one of `roots` (the
 * main tree and its worktrees); `<dir>` is its deepest tracked directory of at
 * most three segments (`opts.trackedDirs`, the project's tracked directories).
 * Without `trackedDirs` a script has no path tokens.
 */
export function scriptTokens(body, name = '', opts = {}) {
  const { tokens, paths } = scriptFingerprint(body, name);
  for (const t of pathTokens(paths, opts)) tokens.add(t);
  return tokens;
}

/**
 * A script's tokens without its path tokens, and the raw path-like strings it
 * names (`paths`, distinct): the part that depends on nothing but the script, so
 * it can be cached; `pathTokens` resolves the paths against a project.
 */
export function scriptFingerprint(body, name = '') {
  // Comments are prose; a parenthesis in a sentence would read as a call.
  const s = String(body ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\w"'`\\])\/\/[^\n]*/g, '$1')
    .replace(/^[ \t]*#(?!!)[^\n]*/gm, '');
  const tokens = new Set();
  const own = new Set();
  for (const m of s.matchAll(/\b(?:function\*?|const|let|var|def|class)\s+([A-Za-z_$][\w$]*)/g)) own.add(m[1]);
  for (const m of s.matchAll(/(^|[^\w$.])([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g)) own.add(m[2]);

  for (const m of s.matchAll(/(\.?)([A-Za-z_$][\w$]*)\s*\(/g)) {
    const fn = m[2];
    if (GENERIC_CALLS.has(fn) || own.has(fn) || fn.length < 3) continue;
    tokens.add(`call:${fn}`);
  }
  const addModule = (spec) => {
    if (!GENERIC_MODULES.has(spec) && !spec.startsWith('.')) tokens.add(`mod:${spec}`);
  };
  for (const m of s.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\brequire\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    addModule((m[1] ?? m[2] ?? m[3]).replace(/^node:/, ''));
  }
  for (const m of s.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) addModule((m[1] ?? m[2]).split('.')[0]);
  for (const m of s.matchAll(/\b(playwright-cli|curl|wget|pdftotext|pdfinfo|pdftoppm|psql|jq|ffmpeg|magick|convert|sips|deno|wrangler|gh)\b/g)) {
    tokens.add(`cli:${m[1]}`);
  }
  for (const m of s.matchAll(/\bnpx\s+([\w@/.-]+)(?:\s+([a-z][\w-]*))?/g)) tokens.add(`cli:${m[1]}${m[2] ? ` ${m[2]}` : ''}`);
  for (const m of s.matchAll(/\bgit\s+([a-z][\w-]*)/g)) tokens.add(`cli:git ${m[1]}`);
  for (const m of s.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)) tokens.add(`host:${m[1].toLowerCase()}`);
  const paths = new Set();
  for (const m of s.matchAll(PATH_LIKE_RE)) {
    const p = m[1].replace(/[.,;:]+$/, '');
    if (p.includes('/') && !p.split('/').includes('..')) paths.add(p);
  }
  if (/\.sql$/i.test(name) || /\bpsql\b/.test(name)) {
    for (const m of s.matchAll(/\b(?:from|join|update|into)\s+(?:public\.)?([a-z_][a-z0-9_]*)/gi)) tokens.add(`table:${m[1].toLowerCase()}`);
  }
  return { tokens, paths: [...paths].sort() };
}

/** A path-like string: slash-separated name characters, not the tail of a URL or a longer word. */
const PATH_LIKE_RE = /(?<![\w.:/@~-])((?:\$\{?\w+\}?)?\/?(?:[\w@.-]+\/)+[\w@.-]*)/g;

/** The git worktree folders Claude Code makes inside a project: `<root>/.claude/worktrees/<name>/…`. */
const WORKTREE_IN_ROOT_RE = /^(.*?)\/\.claude\/worktrees\/[^/]+(?:\/(.*))?$/;

/**
 * A path made relative to the project: an absolute one must lie under one of `roots`
 * (or a `.claude/worktrees/<name>` folder of one); a relative one loses a leading
 * `./` and `../`. Null for any other absolute path.
 */
export function projectRelative(path, roots = []) {
  // A path built on a shell variable (`$ROOT/dir/x`): the variable is taken to hold a project root.
  const viaVariable = /^\$\{?\w+\}?\/(.*)$/.exec(path);
  if (viaVariable) return viaVariable[1];
  if (!path.startsWith('/')) return path.replace(/^(?:\.\.?\/)+/, '');
  const wt = WORKTREE_IN_ROOT_RE.exec(path);
  if (wt && roots.includes(wt[1])) return wt[2] ?? '';
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    if (path === root) return '';
    if (path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  }
  return null;
}

/**
 * The `path:<dir>` token of one path-like string: its deepest tracked directory of
 * at most three segments, or null (outside the project, not under a tracked directory).
 */
export function pathToken(path, { trackedDirs, roots = [] } = {}) {
  if (!trackedDirs) return null;
  const rel = projectRelative(path, roots);
  if (!rel) return null;
  const segs = rel.split('/').filter((x) => x !== '' && x !== '.');
  for (let n = Math.min(3, segs.length); n >= 1; n--) {
    const dir = segs.slice(0, n).join('/');
    if (trackedDirs.has(dir)) return `path:${dir}`;
  }
  return null;
}

/** The distinct path tokens of a list of path-like strings. */
export function pathTokens(paths, opts) {
  const out = new Set();
  for (const p of paths ?? []) {
    const t = pathToken(p, opts);
    if (t) out.add(t);
  }
  return out;
}

/**
 * Inverse document frequency per token, counted over `units` — one entry per
 * session (and per committed script), each `{ id, tokens: Iterable }`. A
 * token present in fewer than two units cannot link two of them and is left
 * out, as is one present in more than `maxShare` of them (it says nothing).
 */
export function buildIdf(units, { maxShare = 0.4 } = {}) {
  const df = new Map();
  for (const u of units) for (const t of new Set(u.tokens)) df.set(t, (df.get(t) ?? 0) + 1);
  const n = units.length;
  const idf = new Map();
  for (const [t, d] of df) {
    if (d < 2 || d > Math.max(2, n * maxShare)) continue;
    idf.set(t, Math.log(n / d));
  }
  return idf;
}

/**
 * Weighted Jaccard of two token sets under `idf`; tokens without a weight are
 * ignored. Below `minShared` common tokens it is 0: one shared repository
 * path or one shared call is a coincidence, not the same script.
 */
export function similarity(a, b, idf, { minShared = 2 } = {}) {
  let inter = 0;
  let union = 0;
  let shared = 0;
  const seen = new Set();
  for (const t of a) {
    const w = idf.get(t);
    if (w === undefined) continue;
    seen.add(t);
    union += w;
    if (b.has(t)) {
      inter += w;
      shared++;
    }
  }
  for (const t of b) {
    if (seen.has(t)) continue;
    const w = idf.get(t);
    if (w !== undefined) union += w;
  }
  return union && shared >= minShared ? inter / union : 0;
}

/**
 * How much of `a`'s weight `b` also carries — for a throwaway script against
 * a committed tool, which does more than any one script and would score low
 * on a symmetric measure although it covers everything the script does.
 */
export function containment(a, b, idf, { minShared = 2 } = {}) {
  let inter = 0;
  let total = 0;
  let shared = 0;
  for (const t of a) {
    const w = idf.get(t);
    if (w === undefined) continue;
    total += w;
    if (b.has(t)) {
      inter += w;
      shared++;
    }
  }
  return total && shared >= minShared ? inter / total : 0;
}

/**
 * A one-line "does:" description of a group of scripts: the weighted tokens
 * most of its members share, then the rarest.
 */
export function topTokens(members, idf, n = 6) {
  const count = new Map();
  for (const m of members) for (const t of m) if (idf.has(t)) count.set(t, (count.get(t) ?? 0) + 1);
  return [...count.keys()]
    .sort((x, y) => count.get(y) - count.get(x) || idf.get(y) - idf.get(x) || x.localeCompare(y))
    .slice(0, n);
}

/**
 * Groups the current session's scripts by similarity (single linkage), then
 * finds for each group the earlier sessions with a script of the same kind
 * (similarity ≥ `threshold`) and the committed scripts that already do most
 * of what it does (containment ≥ `committedThreshold`).
 *
 *   current:   [{ session, name, kind, agent, ts, tokens: Set }]
 *   history:   [{ session, name, kind, agent, ts, path, tokens: Set }]
 *   committed: [{ path, tokens: Set }]
 *
 * Returns groups ordered by how many earlier sessions repeat them, each numbered in that
 * order (`kind`, from 1), with its own scripts (`scripts`) and, for each earlier session, the
 * one that matched best and all that matched (`earlierSessions[].scripts`).
 */
export function matchScriptHistory(current, history, committed, { threshold = DEFAULT_THRESHOLD, committedThreshold = DEFAULT_COMMITTED_THRESHOLD } = {}) {
  const units = [];
  const bySession = new Map();
  for (const h of [...history, ...current.map((c) => ({ ...c, session: '__current__' }))]) {
    const set = bySession.get(h.session) ?? new Set();
    for (const t of h.tokens) set.add(t);
    bySession.set(h.session, set);
  }
  for (const [id, tokens] of bySession) units.push({ id, tokens });
  for (const c of committed) units.push({ id: c.path, tokens: c.tokens });
  const idf = buildIdf(units);

  // Versions of one script inside the current session (capture.js,
  // capture2.js …) form one group: each joins the first group whose first
  // script it resembles. Joining on any member instead chains unrelated
  // scripts together through a run of small overlaps.
  const groups = [];
  for (const c of current) {
    if (![...c.tokens].some((t) => idf.has(t))) continue; // nothing distinctive to match on
    const g = groups.find((members) => similarity(members[0].tokens, c.tokens, idf) >= threshold);
    if (g) g.push(c);
    else groups.push([c]);
  }

  const out = [];
  for (const members of groups) {
    const best = (cand) => Math.max(...members.map((m) => similarity(m.tokens, cand, idf)));
    const earlier = new Map();
    for (const h of history) {
      const score = best(h.tokens);
      if (score < threshold) continue;
      const prev = earlier.get(h.session);
      const scripts = [...(prev?.scripts ?? []), { agent: h.agent, name: h.name, ts: h.ts, path: h.path }];
      const top = !prev || score > prev.score ? { session: h.session, name: h.name, ts: h.ts, agent: h.agent, path: h.path, score } : prev;
      earlier.set(h.session, { ...top, scripts });
    }
    const covered = (cand) => Math.max(...members.map((m) => containment(m.tokens, cand, idf)));
    const lookalikes = committed
      .map((c) => ({ path: c.path, score: covered(c.tokens) }))
      .filter((c) => c.score >= committedThreshold)
      .sort((a, b) => b.score - a.score);
    out.push({
      names: [...new Set(members.map((m) => m.name))],
      scripts: members.map((m) => ({ session: m.session, agent: m.agent, name: m.name, ts: m.ts })),
      count: members.length,
      does: topTokens(members.map((m) => m.tokens), idf),
      earlierSessions: [...earlier.values()].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0)),
      committed: lookalikes,
    });
  }
  return out.sort((a, b) => b.earlierSessions.length - a.earlierSessions.length || b.count - a.count).map((g, i) => ({ kind: i + 1, ...g }));
}

// ── Committed scripts by wall time ───────────────────────────────────────────
//
// The other kind of cross-session waste: a committed script every run waits on.
// A slow script costs minutes but almost no tokens (the agent only waits), so
// a token-ranked profile never surfaces it, and each session's share of it looks
// small. Added up over the last 30 days it is the evidence for profiling the
// script once.

const SCRIPT_EXT = `(?:${SCRIPT_EXTENSIONS.join('|')})`;

/** Path-like words ending in a script extension, each in command position or after a quote or `=`. */
const SCRIPT_PATH_RE = new RegExp(`(?:^|[\\s'"=(])((?:\\$\\{?\\w+\\}?)?(?:\\/?[\\w@.-]+\\/)*[\\w@.-]+\\.${SCRIPT_EXT})(?=$|[\\s'";|&)])`, 'g');

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * What `committedScriptOf` knows of a project:
 *   scriptDirs   the project's script folders (settings -> scriptDirs), relative
 *   dispatchers  the names of the installed plugins' dispatchers (lib/plugins.mjs)
 *   roots        absolute paths of the main tree and its worktrees
 */
const toolReCache = new Map();
function dispatcherRe(dispatchers) {
  if (!dispatchers?.length) return null;
  const key = dispatchers.join('\0');
  if (!toolReCache.has(key)) {
    // The dispatcher in command position: at the start or after `;`, `&`, `|` or `(`, behind any
    // `VAR=value` prefixes, bare or by its path. Only the tool is kept, so `image generate` and
    // `image animate` count as one tool. A mention that is not a call (`grep <name> ...`,
    // `<name>.json`, `/<name>:<skill>`) does not match.
    const names = dispatchers.map(escapeRe).join('|');
    toolReCache.set(
      key,
      new RegExp(`(?:^|[;&|(])\\s*(?:[A-Za-z_]\\w*=(?:"[^"]*"|'[^']*'|[^\\s;&|()]*)\\s+)*(?:[^\\s;&|()'"]*\\/)?(${names})[ \\t]+([a-z][\\w-]*)(?=$|[\\s'";|&)])`),
    );
  }
  return toolReCache.get(key);
}

/**
 * The committed script a Bash command runs: the first tracked script it names
 * under one of `scriptDirs` (a relative path, or an absolute one from any checkout
 * or worktree of the project), or the first `<dispatcher> <tool>` it calls (an
 * installed plugin's tools are committed tools too, reached through its
 * dispatcher): or null. A command chaining several scripts is counted under its
 * first, since the time of a Bash call cannot be split between the scripts it ran.
 */
export function committedScriptOf(command, { scriptDirs = [], dispatchers = [], roots = [] } = {}) {
  if (typeof command !== 'string') return null;
  const dirs = scriptDirs.map((d) => d.replace(/\/+$/, ''));
  let script = null;
  if (dirs.length) {
    for (const m of command.matchAll(SCRIPT_PATH_RE)) {
      const rel = projectRelative(m[1], roots);
      if (rel && dirs.some((d) => rel.startsWith(`${d}/`))) {
        script = { index: m.index, path: rel };
        break;
      }
    }
  }
  const re = dispatcherRe(dispatchers);
  const tool = re ? re.exec(command) : null;
  if (script && (!tool || script.index <= tool.index)) return script.path;
  return tool ? `${tool[1]} ${tool[2]}` : null;
}

const SCRIPT_FILE_RE = new RegExp(`\\.${SCRIPT_EXT}$`);
const HEREDOC_RE = /(<<-?\s*(['"]?)(\w+)\2[^\n]*)\n[\s\S]*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$)/g;

/** The simple commands of a shell command line: split at `&&`, `||`, `;`, `|`, `&` and a newline outside quotes, heredoc bodies and line continuations dropped. */
function simpleCommands(command) {
  const text = command.replace(HEREDOC_RE, '$1\n').replace(/\\\r?\n/g, ' ');
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"') cur += text[++i] ?? '';
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '\\') {
      cur += ch + (text[++i] ?? '');
    } else if (ch === ';' || ch === '|' || ch === '&' || ch === '\n') {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}
const INTERPRETERS = new Set(['node', 'nodejs', 'tsx', 'ts-node', 'bun', 'deno', 'python', 'python3', 'bash', 'sh', 'zsh', 'npx', 'bunx', 'pnpx']);
const AFTER_INTERPRETER = new Set(['run', 'exec', 'dlx', 'tsx', 'ts-node', 'node']);
const PREFIX_WORDS = new Set(['env', 'time', 'nohup', 'exec', 'command', 'sudo', 'caffeinate']);
const unquote = (t) => t.replace(/^["'`]+|["'`]+$/g, '');

/** A folder or file token resolved against the project: relative to the project, or null (outside it, or unknown). `dir` is the working folder, relative to the project. */
function resolveIn(token, dir, roots) {
  if (token.includes('$') && !/^\$\{?\w+\}?\//.test(token)) return null;
  if (token.startsWith('~')) return null;
  if (token.startsWith('/') || /^\$\{?\w+\}?\//.test(token)) {
    const rel = projectRelative(token, roots);
    return rel === null ? null : posix.normalize(rel || '.');
  }
  if (dir === null) return null;
  const rel = posix.normalize(posix.join(dir || '.', token));
  return rel.startsWith('..') ? null : rel;
}

/**
 * The script files a Bash command runs, as paths relative to the project: a script named after
 * an interpreter (`node x.mjs`, `bash x.sh`, `npx tsx x.ts`, `deno run x.ts`, flags allowed
 * between) or run directly by a path that names its folder (`./x.sh`, `/abs/x.sh`, `$ROOT/x.sh`), at the start of a command or after `&&`, `||`, `;`, `|`.
 * A script only mentioned (`cat x.mjs`, `grep … x.mjs`, a path to a test runner) does not count.
 * A relative path is resolved against `cwd`, the session's working folder, and moves with a
 * `cd <folder>` earlier in the command. `setup` uses this to find the folders the project's
 * scripts run from.
 */
export function scriptRunsIn(command, { cwd = null, roots = [] } = {}) {
  if (typeof command !== 'string') return [];
  let dir = cwd === null ? '' : (projectRelative(cwd, roots) ?? null);
  const out = new Set();
  for (const part of simpleCommands(command)) {
    const tokens = part.replace(/^[\s({]+/, '').replace(/[\s)}]+$/, '').split(/\s+/).map(unquote).filter(Boolean);
    while (tokens.length && (/^[A-Za-z_]\w*=/.test(tokens[0]) || PREFIX_WORDS.has(tokens[0]))) tokens.shift();
    if (!tokens.length) continue;
    if (tokens[0] === 'cd') {
      dir = tokens[1] && tokens[1] !== '-' ? resolveIn(tokens[1], dir, roots) : null;
      if (tokens[1]?.includes('$') && dir === null) dir = '';
      continue;
    }
    let script = null;
    if (INTERPRETERS.has(tokens[0].split('/').pop())) script = tokens.slice(1).find((t) => t === '-' || (!t.startsWith('-') && !AFTER_INTERPRETER.has(t))) ?? null;
    else if (/^(?:\.\/|\/|\$)/.test(tokens[0])) script = tokens[0];
    if (!script || !SCRIPT_FILE_RE.test(script)) continue;
    const rel = resolveIn(script, dir, roots);
    if (rel) out.add(rel);
  }
  return [...out];
}

/**
 * The committed tools a Bash command runs, each once: the scripts under `scriptDirs` it runs
 * (`scriptRunsIn`, in a loop or a condition too) and the first installed plugin's tool it calls
 * (`<dispatcher> <tool>`). Stricter than `committedScriptOf`, which takes a script the command
 * only names: reading or searching a tool's file is not using the tool.
 */
export function committedRunsOf(command, { scriptDirs = [], dispatchers = [], roots = [] } = {}) {
  if (typeof command !== 'string') return [];
  const dirs = scriptDirs.map((d) => `${d.replace(/\/+$/, '')}/`);
  const flat = command.replace(/(^|[;&|\n])\s*(?:(?:do|then|else|if|elif|while|until|!)\s+)+/g, '$1 ').replace(/\$\(/g, ';');
  const out = scriptRunsIn(flat, { roots }).filter((p) => dirs.some((d) => p.startsWith(d)));
  const tool = dispatcherRe(dispatchers)?.exec(flat);
  if (tool) out.push(`${tool[1]} ${tool[2]}`);
  return out;
}

/** Programs that only read, move or print what is there: a result they show was made by an earlier call. */
const READERS = new Set(
  'cat head tail less more grep egrep fgrep rg ugrep sed awk cut sort uniq wc tr jq yq ls find fd xargs echo printf tee diff cmp stat file du date cd pwd mkdir cp mv rm ln touch chmod test [ [[ for do done break continue while until if then else elif fi case esac select function set export unset local read wait sleep kill pgrep pkill ps lsof sips true false exit return source . git gh open column paste nl tac strings basename dirname realpath readlink which type seq'.split(' '),
);

/**
 * The programs a Bash command runs that can have made something, in the order it names them: a
 * script by its path (relative to the project where it is inside it), any other program by its
 * name and the subcommand after it (`trail-kit validate`). Left out are programs that only read
 * or move files (`READERS`) and code written inline (`node -e`, `python3 - <<E`). A path held in
 * a variable the command itself sets (`T=/x/bin/trail-kit; $T validate`) is followed.
 */
export function programsIn(command, { roots = [] } = {}) {
  if (typeof command !== 'string') return [];
  const flat = command.replace(HEREDOC_RE, '$1\n').replace(/(^|[;&|\n])\s*(?:(?:do|then|else|if|elif|while|until|!)\s+)+/g, '$1 ').replace(/\$\(/g, ';');
  const vars = new Map();
  const follow = (t) => t.replace(/^\$\{?(\w+)\}?/, (all, name) => vars.get(name) ?? all);
  const out = new Set();
  for (const part of simpleCommands(flat)) {
    const tokens = part.replace(/^[\s({]+/, '').replace(/[\s)}]+$/, '').split(/\s+/).map(unquote).filter(Boolean);
    while (tokens.length && (/^[A-Za-z_]\w*=/.test(tokens[0]) || PREFIX_WORDS.has(tokens[0]))) {
      const [, name, value] = /^([A-Za-z_]\w*)=(.*)$/.exec(tokens[0]) ?? [];
      if (name) vars.set(name, unquote(follow(value)));
      tokens.shift();
    }
    if (!tokens.length) continue;
    let at = 0;
    if (INTERPRETERS.has(tokens[0].split('/').pop())) {
      at = tokens.findIndex((t, i) => i > 0 && (t === '-' || /^(?:-e|-c|-p|--eval|--print)$/.test(t) || (!t.startsWith('-') && !AFTER_INTERPRETER.has(t))));
      if (at < 0 || tokens[at].startsWith('-')) continue;
    }
    const program = follow(tokens[at]);
    if (SCRIPT_FILE_RE.test(program)) {
      out.add(projectRelative(program, roots) ?? program);
      continue;
    }
    const name = program.split('/').pop();
    if (!/^[A-Za-z][\w.@-]*$/.test(name) || READERS.has(name)) continue;
    const sub = tokens[at + 1];
    out.add(sub && /^[a-z][\w-]*$/.test(sub) ? `${name} ${sub}` : name);
  }
  return [...out];
}

/**
 * Wall time per committed script across sessions: calls, sessions, total, median
 * and longest, and what the given sessions spent on it, ranked by total. `calls`
 * are `{ script, session, ms }`, a background call (no wait) included as what it
 * cost the run, which is close to nothing.
 */
export function scriptTimeTable(calls, currentSessions = new Set()) {
  const by = new Map();
  for (const c of calls) {
    if (!c?.script || !Number.isFinite(c.ms)) continue;
    let row = by.get(c.script);
    if (!row) {
      row = { script: c.script, calls: 0, totalMs: 0, maxMs: 0, sessions: new Set(), durations: [], currentCalls: 0, currentMs: 0 };
      by.set(c.script, row);
    }
    row.calls += 1;
    row.totalMs += c.ms;
    row.maxMs = Math.max(row.maxMs, c.ms);
    row.sessions.add(c.session);
    row.durations.push(c.ms);
    if (currentSessions.has(c.session)) {
      row.currentCalls += 1;
      row.currentMs += c.ms;
    }
  }
  return [...by.values()]
    .map((r) => {
      const d = r.durations.sort((a, b) => a - b);
      const mid = Math.floor(d.length / 2);
      const medianMs = d.length % 2 ? d[mid] : (d[mid - 1] + d[mid]) / 2;
      return {
        script: r.script,
        calls: r.calls,
        sessions: r.sessions.size,
        totalMs: r.totalMs,
        medianMs,
        maxMs: r.maxMs,
        currentCalls: r.currentCalls,
        currentMs: r.currentMs,
      };
    })
    .sort((a, b) => b.totalMs - a.totalMs);
}

// ── The same external input, fetched again in session after session ──────────
//
// A third kind of cross-session waste: a committed script run against the same
// outside page or service in one session after another, its output kept by
// nothing, so every run makes it afresh. Each run is cheap and the script is
// the shared tool, so neither the token ranking, the throwaway-script history
// nor the wall-time table points at it.

const URL_RE = /\bhttps?:\/\/[^\s'"`<>()|;&]+/g;
const LOCAL_HOST_RE = /^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\]|::1)$/i;

/** `host/path` of a URL, `www.` and the trailing slash dropped, query kept off; null for a local or unreadable one. */
function normalizeTarget(raw) {
  let u;
  try {
    u = new URL(raw.replace(/[.,]+$/, ''));
  } catch {
    return null;
  }
  if (LOCAL_HOST_RE.test(u.hostname)) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.replace(/\/+$/, '') || '/';
  return `${host}${path}`;
}

/**
 * The outside pages or services a Bash command points a script at: every
 * non-local http(s) URL in it, and with `--base <url> --pages a,b` each page
 * under that base. Sorted, each once; empty for a command that reaches nothing
 * outside this machine.
 */
export function externalTargetsOf(command) {
  if (typeof command !== 'string') return [];
  const out = new Set();
  for (const m of command.match(URL_RE) ?? []) {
    const t = normalizeTarget(m);
    if (t) out.add(t);
  }
  const base = /--base[=\s]+['"]?(https?:\/\/[^\s'"]+)/.exec(command)?.[1];
  const pages = /--pages[=\s]+['"]?([^\s'"]+)/.exec(command)?.[1];
  if (base && pages && normalizeTarget(base)) {
    out.delete(normalizeTarget(base));
    for (const p of pages.split(',').filter(Boolean)) {
      let full;
      try {
        full = new URL(p, base.endsWith('/') ? base : `${base}/`).href;
      } catch {
        continue;
      }
      const t = normalizeTarget(full);
      if (t) out.add(t);
    }
  }
  return [...out].sort();
}

/**
 * The same committed script pointed at the same outside target in at least
 * `minSessions` sessions: script, target, sessions, calls, wall time, the first
 * and last day, and what the given sessions did of it — ranked by sessions, then
 * wall time. `calls` are `{ script, session, ts, ms, targets }`.
 */
export function repeatedExternalInputs(calls, currentSessions = new Set(), { minSessions = 3 } = {}) {
  const by = new Map();
  for (const c of calls) {
    if (!c?.script || !Array.isArray(c.targets)) continue;
    for (const target of c.targets) {
      const key = `${c.script} ${target}`;
      let row = by.get(key);
      if (!row) {
        row = { script: c.script, target, calls: 0, totalMs: 0, sessions: new Set(), firstTs: Infinity, lastTs: -Infinity, currentCalls: 0 };
        by.set(key, row);
      }
      row.calls += 1;
      row.totalMs += Number.isFinite(c.ms) ? c.ms : 0;
      row.sessions.add(c.session);
      if (Number.isFinite(c.ts)) {
        row.firstTs = Math.min(row.firstTs, c.ts);
        row.lastTs = Math.max(row.lastTs, c.ts);
      }
      if (currentSessions.has(c.session)) row.currentCalls += 1;
    }
  }
  return [...by.values()]
    .filter((r) => r.sessions.size >= minSessions)
    .map((r) => ({
      script: r.script,
      target: r.target,
      calls: r.calls,
      sessions: r.sessions.size,
      totalMs: r.totalMs,
      firstTs: Number.isFinite(r.firstTs) ? r.firstTs : null,
      lastTs: Number.isFinite(r.lastTs) ? r.lastTs : null,
      currentCalls: r.currentCalls,
    }))
    .sort((a, b) => b.sessions - a.sessions || b.totalMs - a.totalMs);
}

// ── The skills a transcript listed, invoked and typed ───────────────────────

/**
 * Adds one parsed transcript line to `acc` (`{ listed: {name: chars}, invoked: [], typed: [] }`):
 * each skill of a skill listing (an attachment line, `- <name>: <description>` per skill) with
 * its line's characters, the skill a Skill tool call names, and a slash command the person
 * typed. Plugin skills are listed and invoked as `<plugin>:<name>`.
 */
export function addSkillUse(acc, o) {
  const a = o?.attachment;
  if (o?.type === 'attachment' && a?.type === 'skill_listing') {
    for (const line of String(a.content ?? '').split('\n')) {
      const m = line.match(/^- ([^:\s]+(?::[^:\s]+)?):/);
      if (m) acc.listed[m[1]] = line.length + 1;
    }
  }
  if (o?.type === 'assistant') {
    for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
      if (b?.type === 'tool_use' && b.name === 'Skill' && b.input?.skill) acc.invoked.push(String(b.input.skill));
    }
  }
  if (o?.type === 'user' && !o.isMeta) {
    const c = typeof o.message?.content === 'string' ? o.message.content : '';
    const m = c.match(/<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/);
    if (m) acc.typed.push(m[1]);
  }
  return acc;
}

/**
 * The listed skills the model never invoked, over the transcripts given: `entries` are
 * `{ session, listed, invoked, typed }`, one per transcript. A skill is listed in a session
 * when any of its transcripts listed it; invoked when a Skill call named it, by its own name or
 * as `<plugin>:<name>`; typed when the person typed it as a slash command. Returns how many
 * sessions listed skills, how many skills were listed and how many the model invoked, and the
 * idle ones: listed in `minSessions` sessions or more and never invoked by the model, the
 * largest listing entry first, each with the sessions that listed it and the times it was typed.
 */
export function idleSkills(entries, { minSessions = 3 } = {}) {
  const bare = (s) => String(s).replace(/^.*:/, '');
  const skills = new Map();
  const invoked = new Set();
  const typed = new Map();
  for (const e of entries) {
    for (const [name, chars] of Object.entries(e.listed ?? {})) {
      const s = skills.get(name) ?? { name, chars: 0, sessions: new Set() };
      s.chars = Math.max(s.chars, chars);
      s.sessions.add(e.session);
      skills.set(name, s);
    }
    for (const n of e.invoked ?? []) invoked.add(bare(n));
    for (const n of e.typed ?? []) typed.set(bare(n), (typed.get(bare(n)) ?? 0) + 1);
  }
  const idle = [...skills.values()]
    .filter((s) => !invoked.has(bare(s.name)) && s.sessions.size >= minSessions)
    .map((s) => ({ name: s.name, chars: s.chars, sessions: s.sessions.size, typed: typed.get(bare(s.name)) ?? 0 }))
    .sort((x, y) => y.chars - x.chars || x.name.localeCompare(y.name));
  const sessions = new Set([...skills.values()].flatMap((s) => [...s.sessions])).size;
  return { sessions, listed: skills.size, invokedByModel: [...skills.keys()].filter((n) => invoked.has(bare(n))).length, idle };
}

/**
 * Where a listed skill lives, so a proposal knows whether the project can change it: `plugin`
 * for a `<plugin>:<name>` skill, `project` when the project holds its file, `user` when the
 * user's own Claude folder does, otherwise `plugin or built-in`. `has` answers, for a skill
 * name, `{ project, user }`, whether each folder holds `.claude/skills/<name>/SKILL.md` or
 * `.claude/commands/<name>.md`.
 */
export function skillHome(name, has) {
  if (String(name).includes(':')) return 'plugin';
  if (has.project(name)) return 'project';
  if (has.user(name)) return 'user';
  return 'plugin or built-in';
}

// ── A call that failed on a name that does not exist ─────────────────────────

/**
 * An error that says the command, subcommand or file a call ran does not exist: a stale name,
 * the kind a text the session was given (a skill's, a slash command's, an instruction file)
 * can keep sending every session into. Other failures (a red test, a refused call) are not it.
 */
const MISSING_NAME = /unknown (?:sub)?command|command not found|no such (?:file or directory|command)|unrecognized (?:sub)?command|invalid choice|is not a [\w.-]+ command|^exit code 127\b/i;

/** Whether a failed call's error text says the name it ran does not exist. */
export function isMissingName(errorText) {
  return MISSING_NAME.test(String(errorText ?? '').trim());
}

/**
 * Whether a failed call's missing-name error is about the name `calledName` gave it. A
 * one-command call's error can only be its own; in a chain (`a; ls x`, `a | tail`) a later
 * command may be the one that found nothing, so there the error must name the program
 * (`trail-kit: unknown command`, `bash: scripts/x.sh: No such file`, `command not found: x`).
 */
export function errorNamesCall(command, errorText, name) {
  if (!name) return false;
  const single = String(command ?? '').trim().split(/&&|\|\||[;|\n]/).filter((s) => s.trim()).length === 1;
  if (single) return true;
  const program = name.split(' ')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s'"])${program}:|not found: ${program}(?:\\s|$)`, 'im').test(String(errorText ?? ''));
}

/** Words that run the next one: dropped, so `bash scripts/x.sh` is named by its script. */
const RUNNERS = new Set(['bash', 'sh', 'zsh', 'node', 'python', 'python3', 'npx', 'bun', 'deno', 'ruby', 'perl', 'exec', 'sudo', 'env', 'time', 'command']);

/**
 * The name a Bash call ran, as a text would write it: its first command's program and, when the
 * program is a bare word, the subcommand after it (`trail-kit validate`), or the script it runs
 * (`scripts/check-offline.sh` for `bash scripts/check-offline.sh`). `VAR=value` prefixes and the
 * runners above are skipped; an option, a quote or a variable ends the name. Null when nothing is
 * left, or only a bare word, which any text names.
 */
export function calledName(command) {
  const first = String(command ?? '').split(/&&|\|\||[;|\n]/)[0];
  const words = first.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
  while (i < words.length && RUNNERS.has(words[i])) i++;
  const plain = (w) => typeof w === 'string' && /^[A-Za-z0-9_./@~+:-]+$/.test(w) && !w.startsWith('-');
  const pathLike = (w) => w.includes('/') || /\.[A-Za-z0-9]+$/.test(w);
  const program = words[i];
  if (!plain(program)) return null;
  if (pathLike(program)) return program;
  const sub = words[i + 1];
  return plain(sub) && !pathLike(sub) ? `${program} ${sub}` : null;
}

/**
 * The failed names of the sessions other than `currentSessions`, by name: `{ name, sessions,
 * calls, firstTs, lastTs }`. `failures` are `{ name, ts, session }`, one a failed call.
 */
export function failedNameHistory(failures, currentSessions = new Set()) {
  const by = new Map();
  for (const f of failures) {
    if (!f?.name || currentSessions.has(f.session)) continue;
    const row = by.get(f.name) ?? { name: f.name, sessions: new Set(), calls: 0, firstTs: null, lastTs: null };
    row.sessions.add(f.session);
    row.calls += 1;
    if (Number.isFinite(f.ts)) {
      if (row.firstTs === null || f.ts < row.firstTs) row.firstTs = f.ts;
      if (row.lastTs === null || f.ts > row.lastTs) row.lastTs = f.ts;
    }
    by.set(f.name, row);
  }
  return [...by.values()].map((r) => ({ ...r, sessions: r.sessions.size })).sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name));
}

// ── Earlier sessions of the same command ─────────────────────────────────────

/**
 * The sessions opened by the slash command that opened this one, this one among them, oldest
 * first, or null when no command opened this one. `current` and each of `earlier` are
 * `{ session, cost, carried, commits, run }`: `run` as sessionLib's `runEnd` (null for a session
 * no command opened), `carried` the part of its cost that sent again the context its agents had
 * built (sessionLib's `carriedCost`), `commits` the git commits it made. `earlier` holds the
 * other sessions, of any command. Returns `{ command, sessions, cost, carried, stopped }`: the
 * rows, this one marked `current`, what they cost together, how much of it was carried, and how
 * many the person stopped.
 */
export function commandRuns(current, earlier) {
  const command = current?.run?.command;
  if (!command) return null;
  const rows = [...earlier.filter((s) => s.session !== current.session && s.run?.command === command), { ...current, current: true }].sort((a, b) => (a.run.at ?? 0) - (b.run.at ?? 0));
  return { command, sessions: rows, cost: rows.reduce((n, r) => n + (r.cost ?? 0), 0), carried: rows.reduce((n, r) => n + (r.carried ?? 0), 0), stopped: rows.filter((r) => r.run.stop).length };
}

// ── The cache of what each transcript wrote ──────────────────────────────────

/**
 * Bump when the cached entries change shape. 4: each entry holds its failed names
 * (`failedNames`). 5: its cost, when each of its commits was made (`commits`), and a main
 * thread's `run` (sessionLib's `runEnd`). 6: its failed names leave out a chained call whose
 * error is about another command (`errorNamesCall`). 7: the part of its cost that sent again
 * the context it had built (`carried`).
 */
export const CACHE_FORMAT = 7;

/**
 * The key a cache of per-transcript results is valid for: the fingerprint code
 * (`source`) and every input that changes what a transcript yields (the script
 * folders and dispatchers decide which Bash calls are committed tools, the main
 * tree which absolute paths are the project's). A different key rebuilds the cache.
 */
export function historyCacheKey({ source, scriptDirs = [], dispatchers = [], mainTree = '' }) {
  return createHash('sha1')
    .update(String(CACHE_FORMAT))
    .update('\0')
    .update(source)
    .update('\0')
    .update(JSON.stringify([[...scriptDirs].sort(), [...dispatchers].sort(), mainTree]))
    .digest('hex');
}
