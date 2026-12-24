/**
 * What instructions and docs each agent loaded, what carrying them cost, and where an agent read
 * past the passage its brief named. Pure.
 *
 * A load is an instruction file Claude Code attached (at the start, or a nested `CLAUDE.md` when
 * the agent first touched its folder), a skill's or a slash command's text, or a markdown file
 * the agent read. A file an agent of the run wrote is its work, not a doc, and is left out.
 *
 * That a text was loaded is measured. Whether it was used is not, and no count here says so: an
 * agent that follows a rule leaves no sign of it. Reading past the brief is measured too, and
 * says only that the text that ordered the reading and the reading differ.
 */
import { basename, isAbsolute, join } from 'node:path';

/** The most characters a token of text holds, as the cost model counts it. */
const CHARS_PER_TOKEN = 4;
/** The least an agent read past the named passages to be listed: this much, and half of what it read of the file. */
const PAST_CHARS = 4000;

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

/** The sections of a text given as `[lineNumber, text]` pairs: `[{ heading, level, from, to }]`, `to` the line before the next heading of its level or above. */
export function sectionsOf(pairs) {
  const out = [];
  let fenced = false;
  let last = null;
  for (const [n, text] of pairs) {
    if (last !== null && n !== last + 1) fenced = false; // what a gap held is unknown
    last = n;
    if (FENCE.test(text)) fenced = !fenced;
    const h = fenced ? null : HEADING.exec(text);
    if (!h) continue;
    for (const s of out) if (s.to === null && s.level >= h[1].length) s.to = n - 1;
    out.push({ heading: h[2], level: h[1].length, from: n, to: null });
  }
  for (const s of out) s.to ??= last;
  return out;
}

/** A Read result as `[lineNumber, text]` pairs, from its numbered lines. */
export function numberedLines(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = /^\s*(\d+)(?:\t|→)(.*)$/.exec(line);
    if (m) out.push([Number(m[1]), m[2]]);
  }
  return out;
}

/** A whole text as `[lineNumber, text]` pairs. */
export const plainLines = (text, start = 1) => String(text ?? '').split('\n').map((t, i) => [start + i, t]);

/** A line that starts a file's text inside a bundle of several (`===== docs/a.md =====`, `<!-- docs/a.md -->`). */
const BUNDLED = /^\s*(?:(={3,}|-{3,})\s*(?:(?:file|source):?\s*)?`?((?:[\w.@~-]*\/)*[\w.-]+\.md)`?\s*\1|<!--\s*(?:(?:file|source|begin):?\s*)?((?:[\w.@~-]*\/)*[\w.-]+\.md)\s*-->|#{1,6}\s*(?:file|source):\s*`?((?:[\w.@~-]*\/)*[\w.-]+\.md)`?)\s*$/i;

/** A loaded text as the files in it: itself, or each part of a bundle under the part's own path and lines. */
export function unbundled(path, pairs) {
  const parts = [{ path, pairs: [] }];
  let start = 0;
  for (const [n, t] of pairs) {
    const m = BUNDLED.exec(t);
    if (m) {
      parts.push({ path: m[2] ?? m[3] ?? m[4], pairs: [], bundle: path });
      start = n;
    } else parts.at(-1).pairs.push([n - start, t]);
  }
  return parts.filter((p) => p.pairs.some((x) => x[1].trim()));
}

/**
 * The markdown files a shell command printed, each with its lines: `[{ path, pairs }]`, or null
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
      steps.push({ path: place(dir, w[3]), ranges: ranges.map((r) => [Number(r[1]), r[2] === '$' ? Infinity : Number(r[2] ?? r[1])]) });
    } else if (w[0] === 'cat' && w.length === 2) steps.push({ path: place(dir, w[1]), ranges: [[1, Infinity]] });
    else if (w[0] === 'head' && w[1] === '-n' && w.length === 4) steps.push({ path: place(dir, w[3]), ranges: [[1, Number(w[2])]] });
    else return null;
  }
  // Text with no known end is told from the next file's only by an `echo` between them.
  const open = steps.findIndex((s, i) => s.ranges?.some((r) => r[1] === Infinity) && i < steps.length - 1 && !('echo' in steps[i + 1]));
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
    const pairs = [];
    for (const [from, to] of s.ranges) for (let n = from; n <= to && at < end; n++) pairs.push([n, lines[at++]]);
    if (/\.md$/.test(s.path) && pairs.length) files.push({ path: s.path, pairs });
  }
  return files;
}

const squash = (s) => s.replace(/[`*_"'“”‘’]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const WHOLE = /\b(?:in full|whole|entire(?:ly)?|all of|completely|every (?:section|line|part)|end to end|start to finish|top to bottom)\b/i;

/** The lines of the paragraph or bullet that starts at or holds line `n`, a bullet's nested lines included. */
function blockAt(lines, n) {
  const text = (k) => lines.get(k) ?? null;
  const indent = (t) => /^\s*/.exec(t)[0].length;
  const starts = (t) => /^\s*(?:[-*+]|\d+[.)])\s/.test(t) || HEADING.test(t);
  let from = n;
  while (!starts(text(from)) && text(from - 1)?.trim()) from--;
  const depth = indent(text(from));
  const bullet = starts(text(from));
  let to = n;
  for (let k = n + 1; text(k) !== null; k++) {
    const t = text(k);
    if (!t.trim()) {
      if (!bullet) break;
      continue;
    }
    if (HEADING.test(t) || (indent(t) <= depth && (starts(t) || !text(k - 1)?.trim()))) break;
    to = k;
  }
  return [from, to];
}

/**
 * The lines of a file that a brief names, as a Set, `'whole'` where it asks for all of the file,
 * or null where it names no passage of it. `lines` is the file as far as it was read, a Map from
 * line number to text. A passage is named beside the file's name, up to the next file's: by its
 * heading's words, its number (`§ 3`, `sections 2 and 4`), a line range, or quoted words, which
 * stand for the paragraph or bullet that holds them.
 */
export function namedLines(brief, path, lines) {
  const base = basename(path).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const text = String(brief ?? '');
  const mentions = [...text.matchAll(new RegExp(`(?<![\\w-])${base}(?![\\w-])`, 'g'))];
  if (!mentions.length) return null;
  const sections = sectionsOf([...lines].sort((a, b) => a[0] - b[0]));
  const plain = [...lines].map(([n, t]) => [n, squash(t)]);
  const named = new Set();
  const add = (from, to) => {
    for (const n of lines.keys()) if (n >= from && n <= to) named.add(n);
  };
  for (const m of mentions) {
    const end = m.index + m[0].length;
    const after = text.slice(end, end + 600).split(/[\w/-]+\.md\b|\n\s*\n|\n\s*(?:[-*+]|\d+[.)])\s/)[0];
    const before = text.slice(Math.max(0, m.index - 160), m.index).split(/\.md\b|\n|[.;]\s/).at(-1);
    const near = `${before} ${after}`;
    if (WHOLE.test(before) || WHOLE.test(after.split(/[.;]\s|\n/)[0])) return 'whole';
    for (const r of after.matchAll(/(?::|\blines?\s+|L)(\d+)\s*(?:-|–|to|,)\s*L?(\d+)/g)) add(Number(r[1]), Number(r[2]));
    const numbers = new Set();
    for (const r of near.matchAll(/(?:§+|\b(?:sections?|steps?|parts?|chapters?)\b)\s*((?:\d+(?:\.\d+)*[a-z]?(?:\s*(?:,|and|to|&|-|–|§+)\s*)*)+)/gi)) for (const d of r[1].matchAll(/\d+(?:\.\d+)*[a-z]?/g)) numbers.add(d[0]);
    const flat = squash(near);
    for (const s of sections) {
      const num = /^(?:step|part|section|§)?\s*(\d+(?:\.\d+)*[a-z]?)(?=[.):\s—–-]|$)/i.exec(s.heading)?.[1];
      const words = squash(s.heading.replace(/^(?:step|part|section|§)?\s*\d+(?:\.\d+)*[a-z]?[.):]?\s*(?:[—–-]\s*)?/i, ''));
      if ((num && numbers.has(num)) || (words.length >= 8 && flat.includes(words))) add(s.from, s.to);
    }
    for (const q of near.matchAll(/"([^"\n]{6,120})"|“([^”\n]{6,120})”|\*\*([^*\n]{6,120})\*\*/g)) {
      const words = squash(q[1] ?? q[2] ?? q[3]);
      const hit = plain.find(([, t]) => t.includes(words));
      if (!hit) continue;
      const s = sections.find((x) => x.from === hit[0]);
      add(...(s ? [s.from, s.to] : blockAt(lines, hit[0])));
    }
  }
  return named.size ? named : null;
}

const charsOf = (pairs) => pairs.reduce((n, p) => n + p[1].length + 1, 0);

/**
 * An agent's loads (`profileTranscript` with `{ loads: true }`), added up by file, the dearest
 * to carry first: `[{ file, how, loads, chars, cost, past }]`. `cost` is what writing the text
 * to the cache once and sending it on every later call cost. `past` is set where the agent's
 * brief names passages of the file and it read well past them: `{ named, chars, cost }`, the
 * characters named, and those read beside them with their share of the cost.
 *   `skip(path)`   leaves a file out (one the run wrote)
 *   `briefs`       the texts that order the agent's reading: its brief, and any file of the run
 *                  the brief hands it
 */
export function loadsOf(agent, { skip = () => false, briefs = [] } = {}) {
  const files = new Map();
  for (const l of agent.loads ?? []) {
    if (skip(l.path)) continue;
    const f = files.get(l.path) ?? { file: l.path, how: l.how, parts: [] };
    f.parts.push(l);
    files.set(l.path, f);
  }
  return [...files.values()]
    .map(({ file, how, parts }) => {
      const costOf = (keep) => parts.reduce((n, l) => n + (charsOf(l.pairs.filter(keep)) / CHARS_PER_TOKEN) * l.price, 0);
      const lines = new Map(parts.flatMap((l) => l.pairs));
      const chars = parts.reduce((n, l) => n + charsOf(l.pairs), 0);
      const row = { file, how, loads: parts.length, chars, cost: Math.round(costOf(() => true)), past: null };
      if (how !== 'read' && how !== 'bundle') return row;
      const named = namedLines(briefs.join('\n\n'), file, lines);
      if (!(named instanceof Set)) return row;
      const read = charsOf([...lines]);
      const beside = charsOf([...lines].filter(([n]) => !named.has(n)));
      if (beside >= PAST_CHARS && beside >= read / 2) row.past = { named: read - beside, chars: beside, cost: Math.round(costOf(([n]) => !named.has(n))) };
      return row;
    })
    .sort((a, b) => b.cost - a.cost);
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
