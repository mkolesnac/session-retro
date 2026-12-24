/**
 * What instructions and docs each agent loaded, and what carrying them cost. Pure.
 *
 * A load is an instruction file Claude Code attached (at the start, or a nested `CLAUDE.md` when
 * the agent first touched its folder), a skill's or a slash command's text, or a markdown file
 * the agent read.
 *
 * That a text was loaded is measured. Whether it was used is not, and no count here says so: an
 * agent that follows a rule leaves no sign of it. Nor is whether it was asked to read it: a brief
 * names its passages in prose, which only a reader can hold against the calls.
 */
import { isAbsolute, join } from 'node:path';

/** The most characters a token of text holds, as the cost model counts it. */
const CHARS_PER_TOKEN = 4;

/** A line that starts a file's text inside a bundle of several (`===== docs/a.md =====`, `<!-- docs/a.md -->`). */
const BUNDLED = /^\s*(?:(={3,}|-{3,})\s*(?:(?:file|source):?\s*)?`?((?:[\w.@~-]*\/)*[\w.-]+\.md)`?\s*\1|<!--\s*(?:(?:file|source|begin):?\s*)?((?:[\w.@~-]*\/)*[\w.-]+\.md)\s*-->|#{1,6}\s*(?:file|source):\s*`?((?:[\w.@~-]*\/)*[\w.-]+\.md)`?)\s*$/i;

/**
 * A loaded text as the files in it: `[{ path, chars, bundle }]`, the text itself, or each part of
 * a bundle under the part's own path. `lineOf` takes the file's own words from a line, null for
 * a line that is none of the file's.
 */
export function filesIn(path, text, lineOf = (l) => l) {
  const parts = [{ path, chars: 0, bundle: false }];
  for (const line of String(text ?? '').split('\n')) {
    const t = lineOf(line);
    if (t === null) continue;
    const m = BUNDLED.exec(t);
    if (m) parts.push({ path: m[2] ?? m[3] ?? m[4], chars: 0, bundle: true });
    else parts.at(-1).chars += t.length + 1;
  }
  return parts.filter((p) => p.chars > 1);
}

/** The file's own words in a line of a Read result: without its number, null for a line the tool added. */
export const numberedLine = (line) => /^\s*\d+(?:\t|→)(.*)$/.exec(line)?.[1] ?? null;

/**
 * The markdown files a shell command printed, each with its text: `[{ path, text }]`, or null
 * when the output cannot be told apart by file. It reads a chain of `cd`, `echo "…"`,
 * `sed -n 'a,bp;c,dp' file`, `head -n N file` and `cat file`; a pipe, a loop, a variable or a
 * `cat` of several files is not read.
 */
export function printedMarkdown(command, output, cwd = null) {
  const place = (dir, p) => (isAbsolute(p) || !dir ? p : join(dir, p));
  const parts = (String(command ?? '').match(/(?:"[^"]*"|'[^']*'|[^;&\n"'])+/g) ?? []).map((p) => p.replace(/\s2>(?:\/dev\/null|&1)/g, '').trim()).filter((p) => p && !/^1$/.test(p));
  let dir = cwd;
  const steps = [];
  for (const part of parts) {
    const bare = part.replace(/"[^"]*"|'[^']*'/g, 'q');
    if (/[|<>$`*(){}]/.test(bare) || /[$`]/.test(part.replace(/'[^']*'/g, '').replace(/\$p/g, ''))) return null;
    const w = [...part.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    if (w[0] === 'cd' && w.length === 2) dir = place(dir, w[1]);
    else if (w[0] === 'echo') steps.push({ echo: w.slice(1).join(' ') });
    else if (w[0] === 'sed' && w[1] === '-n' && w.length === 4) {
      const ranges = w[2].split(';').map((r) => /^\s*(\d+)(?:,(\d+|\$))?p\s*$/.exec(r));
      if (ranges.some((r) => !r)) return null;
      steps.push({ path: place(dir, w[3]), lines: ranges.reduce((n, r) => n + (r[2] === '$' ? Infinity : Number(r[2] ?? r[1]) - Number(r[1]) + 1), 0) });
    } else if (w[0] === 'cat' && w.length === 2) steps.push({ path: place(dir, w[1]), lines: Infinity });
    else if (w[0] === 'head' && w[1] === '-n' && w.length === 4) steps.push({ path: place(dir, w[3]), lines: Number(w[2]) });
    else return null;
  }
  // Text with no known end is told from the next file's only by an `echo` between them.
  const open = steps.findIndex((s, i) => s.lines === Infinity && i < steps.length - 1 && !('echo' in steps[i + 1]));
  if (open !== -1) return null;
  const lines = String(output ?? '').split('\n');
  const files = [];
  let at = 0;
  for (const [i, s] of steps.entries()) {
    if ('echo' in s) {
      const k = lines.indexOf(s.echo, at);
      if (k !== -1) at = k + 1;
      continue;
    }
    const next = steps[i + 1] && 'echo' in steps[i + 1] ? lines.indexOf(steps[i + 1].echo, at) : -1;
    const end = next === -1 ? lines.length : next;
    const from = at;
    at = Math.min(end, at + s.lines);
    if (/\.md$/.test(s.path) && at > from) files.push({ path: s.path, text: lines.slice(from, at).join('\n') });
  }
  return files;
}

/**
 * An agent's loads (`profileTranscript` with `{ loads: true }`) added up by file, the dearest to
 * carry first: `[{ file, how, loads, chars, cost }]`. `cost` is what writing the text to the
 * cache once and sending it on every later call cost. `skip(path)` leaves a file out.
 */
export function loadsOf(loads, { skip = () => false } = {}) {
  const files = new Map();
  for (const l of loads) {
    if (skip(l.path)) continue;
    const f = files.get(l.path) ?? { file: l.path, how: l.how, loads: 0, chars: 0, cost: 0 };
    f.loads++;
    f.chars += l.chars;
    f.cost += (l.chars / CHARS_PER_TOKEN) * l.price;
    files.set(l.path, f);
  }
  return [...files.values()].map((f) => ({ ...f, cost: Math.round(f.cost) })).sort((a, b) => b.cost - a.cost);
}

/**
 * The loads of all agents (`agents[].instructions`, from `loadsOf`) by file: `[{ file, how,
 * chars, cost, agents: [{ id, chars, cost }] }]`, the dearest first. `nameOf(path)` gives one
 * name to the copies of a file (each worktree's, each version of a plugin's).
 */
export function loadsByFile(agents, { nameOf = (p) => p } = {}) {
  const files = new Map();
  for (const a of agents) {
    for (const l of a.instructions ?? []) {
      const file = nameOf(l.file);
      const f = files.get(file) ?? { file, how: new Set(), chars: 0, cost: 0, agents: new Map() };
      f.how.add(l.how);
      f.chars += l.chars;
      f.cost += l.cost;
      const mine = f.agents.get(a.id) ?? { id: a.id, chars: 0, cost: 0 };
      mine.chars += l.chars;
      mine.cost += l.cost;
      f.agents.set(a.id, mine);
      files.set(file, f);
    }
  }
  return [...files.values()].map((f) => ({ ...f, how: [...f.how].join(', '), agents: [...f.agents.values()].sort((x, y) => y.cost - x.cost) })).sort((x, y) => y.cost - x.cost);
}

/** A plugin's installed file by its plugin's name, without the version: `[trail-tools] docs/maps.md`; null for any other path. */
export function pluginFile(path) {
  const m = /\/plugins\/cache\/[^/]+\/([^/]+)\/[^/]+\/(.+)$/.exec(path);
  return m ? `[${m[1]}] ${m[2]}` : null;
}
