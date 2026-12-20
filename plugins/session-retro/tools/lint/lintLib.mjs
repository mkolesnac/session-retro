/**
 * The pure half of `session-retro lint`: finding the names a project's texts give Claude (the
 * files, package scripts, imports, hook scripts and slash commands they name), resolving them
 * against what the project holds and what its history renamed or deleted, and sizing the load
 * every session carries before it does any work. The IO half (tools/lint/lintProject.mjs)
 * gathers the inputs; nothing here reads a file or runs a program.
 *
 * A broken name is `certain` only when the evidence leaves no doubt that the text is stale:
 * the history renamed or deleted the file it names, the project's package files have no such
 * script, an import or a hook script is missing. A name that is simply not found (a file a run
 * writes, a path relative to some folder) is `unsure`, and the lint never shows it unasked.
 */

// ── Markdown ────────────────────────────────────────────────────────────────

/** Fences whose lines are commands or a file tree, and so name files. */
const SHELL_FENCES = new Set(['', 'sh', 'bash', 'shell', 'zsh', 'console', 'text']);

/**
 * The parts of a Markdown text that can name something, by line (1-based): `code`, each inline
 * code span and each line of a shell or plain fence; `prose`, each line outside fences with its
 * code spans blanked out.
 */
export function partsOf(markdown) {
  const code = [];
  const prose = [];
  let fence = null;
  String(markdown ?? '')
    .split('\n')
    .forEach((text, i) => {
      const line = i + 1;
      const open = text.match(/^\s*(```+|~~~+)\s*([\w+-]*)/);
      if (fence) {
        if (open && open[1][0] === fence.mark[0] && open[1].length >= fence.mark.length && !open[2]) fence = null;
        else if (fence.shell) code.push({ text, line, fence: true });
        return;
      }
      if (open) {
        fence = { mark: open[1], shell: SHELL_FENCES.has(open[2].toLowerCase()) };
        return;
      }
      for (const m of text.matchAll(/`([^`]+)`/g)) code.push({ text: m[1], line, fence: false });
      prose.push({ text: text.replace(/`[^`]*`/g, ' '), line });
    });
  return { code, prose };
}

/** A minimal YAML front matter reader: `key: value` lines, quoted values, `>` and `|` blocks. */
export function frontMatter(text) {
  const m = String(text ?? '').match(/^---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
  if (!m) return {};
  const fields = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const block = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) block.push(lines[++i].trim());
      value = block.join(value[0] === '>' ? ' ' : '\n').trim();
    } else if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    fields[kv[1]] = value;
  }
  return fields;
}

// ── Names ───────────────────────────────────────────────────────────────────

/**
 * A word as a path into the project, `/`-separated and without `./`, or null when it is not
 * one: a path has a folder and a file extension (or ends in `/`). A glob, a placeholder, a
 * variable, a URL, an option, a package (`@scope/name`), a module (`node:fs`), a home or an
 * absolute path is not one. `bare` also takes a name with no folder (a link's target).
 */
export function pathWord(word, { bare = false } = {}) {
  let t = String(word ?? '')
    .trim()
    .replace(/^["'(]+/, '')
    .replace(/["'),.;:!?]+$/, '');
  t = t.replace(/^"?\$\{?CLAUDE_PROJECT_DIR\}?"?\//, '');
  if (!t || /[<>{}$*?[\]|\\=@:~`#%^()'"…]/.test(t) || t.startsWith('/') || t.startsWith('-')) return null;
  // a web address without its scheme (`example.org/a.pdf`), or a range (`v1..v5/`)
  if (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+\//.test(t) || /[^/]\.\.|\.\.[^/]/.test(t)) return null;
  t = t.replace(/^(?:\.\/)+/, '');
  const last = t.replace(/\/$/, '').split('/').pop();
  if (!t.includes('/') && !bare) return null;
  if (!t.endsWith('/') && !/\.[A-Za-z0-9]{1,8}$/.test(last)) return null;
  if (/^\.+$/.test(last)) return null;
  return t;
}

/** `a/b/../c` as `a/c`; null when it climbs out of the project. */
export function normalPath(path) {
  const out = [];
  for (const seg of String(path).split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!out.length) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join('/') + (String(path).endsWith('/') && out.length ? '/' : '');
}

/** Whether `text` holds `word` as a name of its own, not as the end of a longer one. */
const namesWord = (text, word) => new RegExp(`(?:^|[^\\w./-])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text);

const dirOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const joinPath = (dir, rel) => normalPath(dir ? `${dir}/${rel}` : rel);
const strip = (p) => p.replace(/\/$/, '');

/** Words around a stale name that say the text means it as stale: the line is about the rename. */
const ABOUT_THE_CHANGE = /\b(renamed|formerly|deprecated|removed|deleted|no longer|used to|was moved|moved to|replaced|legacy|old name)\b/i;

/** A flag that runs a script in other packages than the one in the folder: left to the profile. */
const WORKSPACE_FLAG = /^(-w|--workspace|--workspaces|--filter|-F|-r|--recursive)(=|$)/;

/** The package scripts a command line runs: `{ name, dir }`, `dir` the folder it runs in, or null. */
export function scriptCalls(command) {
  const out = [];
  const text = String(command ?? '');
  for (const part of text.split(/&&|\|\||;|\|/)) {
    const words = part.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
    const tool = words[i];
    if (!['npm', 'pnpm', 'yarn', 'bun'].includes(tool)) continue;
    let dir = null;
    let name = null;
    let workspace = false;
    let j = i + 1;
    const flags = () => {
      while (j < words.length && words[j].startsWith('-')) {
        const f = words[j];
        if (['--prefix', '-C', '--dir', '--cwd'].includes(f)) dir = words[++j] ?? null;
        else if (WORKSPACE_FLAG.test(f)) workspace = true;
        j++;
      }
    };
    flags();
    const verb = words[j];
    if (verb === 'test' || (verb === 't' && tool === 'npm')) name = 'test';
    else if (verb === 'run' || verb === 'run-script') {
      j++;
      flags();
      name = words[j] ?? null;
    }
    const rest = words.slice(j + 1);
    const own = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest;
    if (own.some((w) => WORKSPACE_FLAG.test(w))) workspace = true;
    if (!name || workspace || !/^[A-Za-z0-9][\w:.-]*$/.test(name)) continue;
    out.push({ name, dir, tool });
  }
  const cd = text.match(/(?:^|[;&(]\s*)cd\s+([^\s;&|]+)/);
  if (cd) for (const c of out) c.dir ??= cd[1];
  return out;
}

/** The slash commands a line of prose or code names: `/name`, never a path or `/plugin:skill`. */
export function slashNames(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/(?:^|[\s(`'"])\/([a-z][a-z0-9_-]*)(?=$|[\s`'".,;)!?]|:(?![\w-]))/gi)) out.push(m[1]);
  return out;
}

/** The `@path` imports of a CLAUDE.md line of prose (Claude Code reads them; code spans are not imports). */
export function importsOf(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/(?:^|\s)@(\S+)/g)) {
    const raw = m[1].replace(/[),.;:!?]+$/, '');
    if (raw.startsWith('~/') || raw.startsWith('/')) continue;
    const p = pathWord(raw, { bare: true });
    if (p && !p.endsWith('/')) out.push(raw);
  }
  return out;
}

/** The markdown link targets of a line of prose that point into the project. */
export function linksOf(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const target = m[1].replace(/#.*$/, '');
    if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/')) continue;
    out.push(target);
  }
  return out;
}

// ── History ─────────────────────────────────────────────────────────────────

/**
 * The renames and deletions in `git log -M --diff-filter=RD --name-status --format=%x01%h %cs`,
 * newest first, as a Map from each old path to its newest event `{ to, commit, date }` (`to`
 * null for a deletion). A file renamed again (`a` to `b` to `c`) gets the last name: `a` → `c`.
 */
export function parseHistory(text) {
  const events = new Map();
  let commit = null;
  let date = null;
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('\x01')) {
      [commit, date] = line.slice(1).trim().split(/\s+/);
      continue;
    }
    const parts = line.split('\t');
    if (/^R\d*$/.test(parts[0]) && parts.length >= 3) {
      if (!events.has(parts[1])) events.set(parts[1], { to: parts[2], commit, date });
    } else if (parts[0] === 'D' && parts.length >= 2) {
      if (!events.has(parts[1])) events.set(parts[1], { to: null, commit, date });
    }
  }
  for (const [from, e] of events) {
    let to = e.to;
    const seen = new Set([from]);
    while (to && events.has(to) && !seen.has(to)) {
      seen.add(to);
      const next = events.get(to);
      if (next.commit === e.commit) break;
      to = next.to;
    }
    events.set(from, { ...e, to });
  }
  return events;
}

/**
 * What the project holds, as the resolvers ask it: whether a path is a file or a folder, and
 * whether one ends with a given path (a text names `lib/x.mjs` for `packages/app/lib/x.mjs`).
 */
export function fileIndex(files) {
  const all = new Set();
  const dirs = new Set();
  for (const f of files) {
    all.add(f);
    let d = dirOf(f);
    while (d && !dirs.has(d)) {
      dirs.add(d);
      d = dirOf(d);
    }
  }
  const paths = [...all, ...dirs];
  return {
    has: (p) => all.has(strip(p)) || dirs.has(strip(p)),
    endsWith: (p) => paths.some((x) => x.endsWith(`/${strip(p)}`)),
    files: all,
  };
}

/** The newest history event of `path`, or of a path ending with it. */
function historyOf(history, path) {
  if (history.has(path)) return { from: path, ...history.get(path) };
  let best = null;
  for (const [from, e] of history) {
    if (from.endsWith(`/${path}`) && (!best || String(e.date) > String(best.date))) best = { from, ...e };
  }
  return best;
}

// ── The checks ──────────────────────────────────────────────────────────────

/**
 * Every name the texts give that points at nothing. `texts` are `{ path, kind, content }`, paths
 * relative to the project root. `project` holds:
 *   index       fileIndex of the project's files
 *   history     parseHistory's Map (empty without git)
 *   ignored     (path) => whether git ignores it (a run's output, kept out on purpose)
 *   packages    Map of folder ('' the root) → Set of its package.json's script names
 *   commands    Set of the slash command and skill names the project and the user have
 *   hooks       [{ file, event, command }] from the settings files
 *   executable  (path) => whether the file may be run
 * Returns findings `{ certain, kind, file, line, name, reason, to? }`.
 */
export function brokenNames(texts, project) {
  const { index, history = new Map(), ignored = () => false, packages = new Map(), commands = new Set(), hooks = [], executable = () => true } = project;
  const out = [];
  const seen = new Set();
  const add = (f) => {
    const key = `${f.file}:${f.line}:${f.kind}:${f.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(f);
  };

  const checkPath = (text, line, raw, { relativeToText = false, kind = 'path', lineText = '' } = {}) => {
    const p = pathWord(raw, { bare: relativeToText });
    if (!p) return;
    const here = dirOf(text.path);
    const tries = [...new Set([relativeToText ? joinPath(here, p) : null, normalPath(p), joinPath(here, p)].filter(Boolean))];
    if (!tries.length) return;
    if (tries.some((t) => index.has(t)) || index.endsWith(p)) return;
    const event = tries.map((t) => historyOf(history, strip(t))).find(Boolean) ?? historyOf(history, strip(p));
    const base = { kind, file: text.path, line, name: relativeToText ? tries[0] : p };
    if (!event) return add({ ...base, certain: false, reason: 'not found' });
    const to = event.to && index.has(event.to) ? event.to : null;
    const reason = to ? `renamed to ${to} in ${event.commit} (${event.date})` : `deleted in ${event.commit} (${event.date})`;
    const aboutIt = ABOUT_THE_CHANGE.test(lineText) || (to && (namesWord(lineText, to) || namesWord(lineText, to.split('/').pop())));
    const certain = !aboutIt && !tries.some((t) => ignored(strip(t)));
    add({ ...base, certain, reason, ...(to ? { to } : {}) });
  };

  const checkScripts = (text, line, command, lineText) => {
    if (!packages.size) return;
    for (const c of scriptCalls(command)) {
      const dir = c.dir ? normalPath(c.dir.replace(/^"?\$\{?CLAUDE_PROJECT_DIR\}?"?\/?/, '')) : null;
      const named = dir !== null && packages.has(strip(dir)) ? packages.get(strip(dir)) : null;
      const has = named ? named.has(c.name) : [...packages.values()].some((s) => s.has(c.name));
      if (has) continue;
      const pool = named ?? packages.get('') ?? new Set([...packages.values()].flatMap((s) => [...s]));
      const near = nearest(c.name, [...pool]);
      const where = named ? `${strip(dir) ? `${strip(dir)}/` : ''}package.json has no script` : 'no package.json in the project has a script';
      // A renamed script leaves a near name behind; a name with none that no line ties to a
      // package (an example, another project's script) is unsure.
      add({
        certain: (named !== null || near.length > 0) && !ABOUT_THE_CHANGE.test(lineText),
        kind: 'package script',
        file: text.path,
        line,
        name: `${c.tool} ${c.name === 'test' ? 'test' : `run ${c.name}`}`,
        reason: `${where} "${c.name}"${near.length ? ` (closest: ${near.join(', ')})` : ''}`,
      });
    }
  };

  for (const text of texts) {
    const { code, prose } = partsOf(text.content);
    const raw = String(text.content ?? '').split('\n');
    const proseAt = new Map(raw.map((l, i) => [i + 1, l]));
    for (const c of code) {
      const lineText = proseAt.get(c.line) ?? c.text;
      for (const w of c.text.split(/\s+/)) checkPath(text, c.line, w, { lineText });
      checkScripts(text, c.line, c.text, lineText);
    }
    for (const p of prose) {
      for (const target of linksOf(p.text)) checkPath(text, p.line, target, { relativeToText: true, kind: 'link', lineText: p.text });
      if (text.kind === 'claude-md' || text.kind === 'import') {
        for (const imp of importsOf(p.text)) {
          const at = joinPath(dirOf(text.path), imp);
          if (!at || index.has(at)) continue;
          add({ certain: true, kind: 'import', file: text.path, line: p.line, name: `@${imp}`, reason: `${at} does not exist, so Claude Code loads nothing for it` });
        }
      }
    }
    for (const part of [...prose, ...code]) {
      for (const name of slashNames(part.text)) {
        if (commands.has(name)) continue;
        const event = [`.claude/commands/${name}.md`, `.claude/skills/${name}/SKILL.md`].map((p) => history.has(p) && { from: p, ...history.get(p) }).find(Boolean);
        if (!event) continue;
        const toName = event.to?.match(/^\.claude\/(?:commands\/(?:.*\/)?([^/]+)\.md|skills\/([^/]+)\/SKILL\.md)$/);
        const to = toName ? toName[1] ?? toName[2] : null;
        const lineText = proseAt.get(part.line) ?? part.text;
        add({
          certain: !ABOUT_THE_CHANGE.test(lineText) && !(to && new RegExp(`/${to}(?![\\w-])`).test(lineText)),
          kind: 'slash command',
          file: text.path,
          line: part.line,
          name: `/${name}`,
          reason: to && commands.has(to) ? `renamed to /${to} in ${event.commit} (${event.date})` : event.to ? `moved to ${event.to} in ${event.commit} (${event.date}), which is not a command` : `deleted in ${event.commit} (${event.date})`,
          ...(to && commands.has(to) ? { to: `/${to}` } : {}),
        });
      }
    }
  }

  for (const h of hooks) {
    const words = String(h.command ?? '')
      .replace(/"?\$\{?CLAUDE_PROJECT_DIR\}?"?\/?/g, '')
      .split(/\s+/)
      .filter(Boolean);
    let i = 0;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
    words.forEach((w, k) => {
      if (k < i) return;
      const p = pathWord(w);
      if (!p) return;
      const at = normalPath(p);
      const base = { certain: true, kind: 'hook', file: h.file, line: null, name: p };
      if (!at || !index.has(at)) add({ ...base, reason: `the ${h.event} hook runs it, and it does not exist` });
      else if (k === i && !executable(at)) add({ ...base, reason: `the ${h.event} hook runs it, and it is not executable` });
    });
  }
  return out;
}

/** Up to three of `names` closest to `name`: within a third of its length in edits, or sharing its first part. */
export function nearest(name, names) {
  const head = name.split(/[:._-]/)[0];
  return names
    .map((n) => ({ n, d: editDistance(name, n) }))
    .filter(({ n, d }) => d <= Math.max(2, Math.floor(name.length / 3)) || n.split(/[:._-]/)[0] === head)
    .sort((a, b) => a.d - b.d || a.n.localeCompare(b.n))
    .slice(0, 3)
    .map(({ n }) => n);
}

export function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

/**
 * The project's skills that the model could start but that the latest sessions' skill listings
 * left out, so the model never saw them. `skills` are `{ name, path, addedAt, modelInvocable }`
 * (`addedAt` ms, when the file came into the project); `listings` are `{ session, startedAt,
 * names }` for the latest sessions that recorded a listing. A skill counts only when every one
 * of those sessions started after it was added and none listed it.
 */
export function unlistedSkills(skills, listings) {
  if (!listings.length) return [];
  const bare = (n) => String(n).replace(/^.*:/, '');
  return skills
    .filter((s) => s.modelInvocable)
    .filter((s) => listings.every((l) => Number.isFinite(s.addedAt) && Number.isFinite(l.startedAt) && l.startedAt > s.addedAt && ![...l.names].some((n) => bare(n) === s.name)))
    .map((s) => ({ name: s.name, path: s.path, sessions: listings.length }));
}

/**
 * The load every session carries: each always-loaded instruction file with its imports, each
 * on-demand CLAUDE.md, the listing entry of each skill the model may start, and each agent's
 * description. `files` are `{ path, kind, chars, imports }` (`kind` 'start' or 'on demand');
 * `skills` and `agents` `{ name, path, chars }`; `ledger` the session ledger's lines of the last
 * 30 days, to count the sessions that loaded each file.
 */
export function standingLoad({ files = [], skills = [], agents = [], ledger = [] }) {
  const loadedBy = (path) => ledger.filter((e) => (e.instructions ?? []).some((f) => f.path === path)).length;
  const sum = (list) => list.reduce((n, x) => n + (x.chars ?? 0), 0);
  return {
    sessions: ledger.length,
    files: files.map((f) => ({ ...f, total: f.chars + sum(f.imports ?? []), sessions: ledger.length ? loadedBy(f.path) : null })).sort((a, b) => b.total - a.total),
    skills: { count: skills.length, chars: sum(skills), largest: [...skills].sort((a, b) => b.chars - a.chars).slice(0, 5) },
    agents: { count: agents.length, chars: sum(agents), largest: [...agents].sort((a, b) => b.chars - a.chars).slice(0, 5) },
  };
}

// ── The report ──────────────────────────────────────────────────────────────

const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const at = (f) => (f.line ? `${f.file}:${f.line}` : f.file);

/** One line for a broken name, as the report and the watcher's note give it. */
export function findingLine(f) {
  return `${at(f)}  ${f.kind}  ${f.name}: ${f.reason}`;
}

/** The text `session-retro lint` prints. */
export function report({ broken, unlisted, load, git }, { unsure = false } = {}) {
  const certain = broken.filter((f) => f.certain);
  const doubtful = broken.filter((f) => !f.certain);
  const lines = [`session-retro lint: ${certain.length} broken name(s), ${unlisted.length} unlisted skill(s); ${doubtful.length} name(s) not found ${unsure ? 'listed below' : '(--unsure lists them)'}`];
  if (!git) lines.push('no git history here: a name not found counts as unsure, since nothing shows it was renamed or deleted');
  lines.push('', `## Broken names (${certain.length})`);
  if (!certain.length) lines.push('none');
  for (const f of certain) lines.push(findingLine(f));
  if (unlisted.length) {
    lines.push('', `## Skills the model may start that the last ${unlisted[0].sessions} session(s) never listed (${unlisted.length})`);
    lines.push('A skill left out of the listing is one the model never sees, so it never starts it on its own.');
    for (const s of unlisted) lines.push(`${s.path}  ${s.name}`);
  }
  if (unsure) {
    lines.push('', `## Not found (${doubtful.length})`, 'A run may write these, or the text may name them from another folder; nothing shows them renamed or deleted.');
    for (const f of doubtful) lines.push(findingLine(f));
  }
  lines.push('', '## Standing load', `chars of text loaded before any work${load.sessions ? `; sessions = how many of the ${load.sessions} sessions of the last 30 days in the session ledger loaded it` : ''}`);
  const onDemand = load.files.filter((f) => f.kind !== 'start');
  const shown = [...load.files.filter((f) => f.kind === 'start'), ...onDemand.slice(0, 5)];
  for (const f of shown) {
    const imports = f.imports?.length ? ` (+${f.imports.length} import(s): ${k(f.chars)} own)` : '';
    lines.push(`${k(f.total).padStart(7)}  ${f.kind === 'start' ? 'every session' : 'on demand    '}  ${f.sessions === null ? '' : `${String(f.sessions).padStart(3)} sessions  `}${f.path}${imports}`);
  }
  if (onDemand.length > 5) lines.push(`         ${onDemand.length - 5} more CLAUDE.md file(s) loaded on demand, in --json`);
  lines.push(`${k(load.skills.chars).padStart(7)}  skill listing: ${load.skills.count} project skill(s) the model may start${load.skills.largest.length ? `; largest ${load.skills.largest.map((s) => `${s.name} ${k(s.chars)}`).join(', ')}` : ''}`);
  if (load.agents.count) lines.push(`${k(load.agents.chars).padStart(7)}  agent descriptions: ${load.agents.count} project agent(s); largest ${load.agents.largest.map((s) => `${s.name} ${k(s.chars)}`).join(', ')}`);
  lines.push('', 'These are sizes, not findings: whether a load costs more than it gives is for a retro to judge from the sessions.');
  return lines.join('\n');
}
