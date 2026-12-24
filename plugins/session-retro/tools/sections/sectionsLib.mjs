/**
 * Pure halves of `sections.mjs`: which sections of its instruction files an agent loaded, what
 * each cost to carry, and what trace of their use its later output holds. No filesystem.
 *
 * What is measured, and what is not:
 *   - A load is measured: the instruction files Claude Code attached, a skill's or a slash
 *     command's text, a markdown file the agent read.
 *   - A trace is measured, and is only a trace: after the load the agent ran, opened or wrote a
 *     name that few sections hold (`names`), cited the section (`cited`), or repeated its words
 *     (`words`, the weak one).
 *   - Use is not measured. A prohibition that was followed leaves no trace, so a section without
 *     one is a lead to read, never a finding. `rules` counts a section's prohibitions for that.
 */
import { COST_WEIGHTS, parseLine, resultText } from '../profile/sessionLib.mjs';

/** Characters per token, near enough to rank sections against each other. */
export const CHARS_PER_TOKEN = 4;

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

/**
 * The sections of a markdown text given as `[lineNumber, text]` pairs (a file read in pieces has
 * gaps): `[{ heading, level, lines: [[n, text]] }]`, in order. Text before the first heading, or
 * after a gap, is under the heading above it, `(top)` when there is none.
 */
export function sectionsOf(pairs) {
  const out = [];
  let cur = null;
  let fenced = false;
  let last = null;
  for (const [n, text] of pairs) {
    if (last !== null && n !== last + 1) fenced = false; // what the gap held is unknown
    last = n;
    if (FENCE.test(text)) fenced = !fenced;
    const h = fenced ? null : HEADING.exec(text);
    if (h) out.push((cur = { heading: h[2], level: h[1].length, lines: [] }));
    else if (!cur) out.push((cur = { heading: '(top)', level: 0, lines: [] }));
    cur.lines.push([n, text]);
  }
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

const plainLines = (text, start = 1) => String(text ?? '').split('\n').map((t, i) => [start + i, t]);

/** The one markdown file a shell command prints whole or in a line range: `{ path, start }`, or null. */
export function printedMarkdown(command) {
  const c = String(command ?? '').trim();
  if (/&&|\|\||;|\n|\||>/.test(c)) return null;
  const m = /^(?:cat|sed\s+-n\s+['"]?(\d+),\d+p['"]?|head(?:\s+-n?\s*\d+)?)\s+["']?([^\s"']+\.md)["']?$/.exec(c);
  return m ? { path: m[2], start: m[1] ? Number(m[1]) : 1 } : null;
}

/** A line that starts a file's text inside a bundle of several (`===== docs/a.md =====`, `<!-- docs/a.md -->`). */
const BUNDLED = /^\s*(?:={3,}|-{3,}|<!--|#{1,6}\s*(?:file|source):)\s*(?:(?:file|source):?\s*)?`?((?:[\w.@~-]*\/)*[\w.-]+\.md)`?\s*(?:={3,}|-{3,}|-->)?\s*$/i;

/** A loaded text as the files in it: itself, or each part of a bundle under the part's own path and lines. */
export function unbundled(path, pairs) {
  const parts = [{ path, pairs: [] }];
  let start = 0;
  for (const [n, t] of pairs) {
    const m = BUNDLED.exec(t);
    if (m) {
      parts.push({ path: m[1], pairs: [], bundle: path });
      start = n;
    } else parts.at(-1).pairs.push([n - start, t]);
  }
  return parts.filter((p) => p.pairs.some((x) => x[1].trim()));
}

const WRITES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/**
 * One agent's transcript as its loads and its later output:
 *   turns     model calls
 *   loads     [{ path, via, turn, until, pairs, weight }]: `turn` the calls made before it arrived,
 *             `until` the number of calls made when a compaction dropped it (null: never)
 *   output    [{ turn, kind, text }]: what the model wrote: `call` (a tool's input), `say`
 *   written   the files it wrote (a run's own files are not its instructions)
 *   missed    shell commands naming a markdown file whose output is not read as a load
 *   attachments  how many of each attachment type the transcript holds
 */
export function agentRecord(lines) {
  const loads = [];
  const output = [];
  const written = new Set();
  const attachments = {};
  const calls = new Map();
  const seen = new Set();
  const seenBlocks = new Set();
  let turns = 0;
  let missed = 0;
  let cwd = null;
  let prefer1h = 0;
  const load = (path, via, pairs) => {
    for (const p of unbundled(path, pairs)) loads.push({ path: p.path, via: p.bundle ? 'bundle' : via, turn: turns, until: null, pairs: p.pairs });
  };
  for (const line of lines) {
    const o = typeof line === 'string' ? parseLine(line) : line;
    if (!o) continue;
    cwd ??= typeof o.cwd === 'string' ? o.cwd : null;
    if (o.type === 'system' && o.subtype === 'compact_boundary') for (const l of loads) l.until ??= turns;
    if (o.type === 'attachment') {
      const a = o.attachment ?? {};
      attachments[a.type] = (attachments[a.type] ?? 0) + 1;
      if (a.type === 'instructions') for (const f of Array.isArray(a.files) ? a.files : []) load(f.path, 'attached', plainLines(f.content));
      if (a.type === 'nested_memory') {
        const text = typeof a.content === 'string' ? a.content : a.content?.content;
        const path = a.path ?? a.content?.path;
        if (path && text) load(path, 'attached later', plainLines(text));
      }
    }
    if (o.type === 'assistant' && o.message) {
      const m = o.message;
      if (m.id && !seen.has(m.id) && m.usage) {
        seen.add(m.id);
        turns++;
        const w = m.usage.cache_creation ?? {};
        prefer1h += (w.ephemeral_1h_input_tokens ?? 0) - (w.ephemeral_5m_input_tokens ?? 0);
      }
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === 'text' && b.text) output.push({ turn: turns, kind: 'say', text: b.text });
        if (b?.type === 'thinking' && b.thinking) output.push({ turn: turns, kind: 'say', text: b.thinking });
        if (b?.type === 'tool_use' && !seenBlocks.has(b.id)) {
          seenBlocks.add(b.id);
          calls.set(b.id, b);
          const values = Object.values(b.input ?? {}).map((v) => (typeof v === 'string' ? v : JSON.stringify(v)));
          output.push({ turn: turns, kind: 'call', tool: b.name, path: b.input?.file_path ?? null, text: values.join('\n') });
          if (WRITES.has(b.name) && b.input?.file_path) written.add(b.input.file_path);
        }
      }
    }
    if (o.type === 'user' && o.message) {
      const content = o.message.content;
      if (o.isMeta) {
        const text = typeof content === 'string' ? content : resultText(content);
        const dir = /^Base directory for this skill: (\S+)/.exec(text)?.[1];
        const title = /^#\s+(.+)$/m.exec(text)?.[1];
        if (dir) load(`${dir}/SKILL.md`, 'skill', plainLines(text));
        else if (title && text.length > 400) load(`command text "${title.slice(0, 60)}"`, 'command', plainLines(text));
      }
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type !== 'tool_result' || b.is_error) continue;
        const c = calls.get(b.tool_use_id);
        const text = resultText(b.content);
        if (c?.name === 'Read' && /\.md$/.test(c.input?.file_path ?? '')) load(c.input.file_path, 'read', numberedLines(text));
        if (c?.name === 'Bash' && /\.md\b/.test(c.input?.command ?? '')) {
          const p = printedMarkdown(c.input.command);
          if (p) load(p.path, 'read', plainLines(text, p.start));
          else if (text.length > 4000) missed++;
        }
      }
    }
  }
  const weight = prefer1h > 0 ? COST_WEIGHTS.cacheWrite1h : COST_WEIGHTS.cacheWrite5m;
  return { turns, loads: loads.map((l) => ({ ...l, weight })), output, written: [...written], missed, attachments, cwd };
}

/** Names a section holds that an agent can run, open or write: its code spans, fenced lines' words, links and paths. */
export function namesOf(text) {
  const out = new Set();
  const add = (w) => {
    const t = String(w).replace(/^[^\w./$@-]+|[^\w/*-]+$/g, '').replace(/^\.\//, '');
    // A name on its own says something only when it is not an everyday word.
    if (t.length >= 5 && t.length <= 80 && /[^a-z]/.test(t.slice(1)) && /[a-z]/i.test(t) && !/^[\d.,:-]+$/.test(t) && !/[<>{}*]/.test(t)) out.add(t);
  };
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    if (m[1].length <= 80 && /\s/.test(m[1].trim())) out.add(m[1].trim());
    for (const w of m[1].split(/\s+/)) add(w);
  }
  for (const m of text.matchAll(/\]\(([^)\s#]+)/g)) add(m[1]);
  for (const m of text.matchAll(/(?:^|[\s("'])((?:[\w.-]+\/)+[\w.-]+\.\w{1,6})\b/gm)) add(m[1]);
  for (const f of text.matchAll(/(?:```|~~~)[^\n]*\n([\s\S]*?)(?:```|~~~)/g)) for (const w of f[1].split(/[\s"'()[\],;=]+/)) add(w);
  return out;
}

const wordsOf = (text) => new Set((text.toLowerCase().match(/[a-z][a-z-]{5,}/g) ?? []));

/** A section's prohibitions and other rules that leave no trace when they are followed. */
export const rulesIn = (text) => (text.match(/\b(never|do not|don't|must not|may not|no longer|without asking|only when|instead of|rather than)\b/gi) ?? []).length;

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether `text` cites a section: its heading's words, or its file and number (`copy.md § 4.2`, `copy.md, 4.2`). */
export function cites(text, file, heading) {
  if (heading === '(top)') return false;
  const bare = heading.replace(/[`*]/g, '');
  const num = /^(\d+(?:\.\d+)*)[.):]?\s/.exec(bare)?.[1];
  const words = bare.replace(/^(\d+(?:\.\d+)*)[.):]?\s+/, '');
  if (words.length >= 12 && /\s/.test(words) && text.toLowerCase().includes(words.toLowerCase())) return true;
  if (!num) return false;
  return new RegExp(`${escape(file.split('/').pop().replace(/\.md$/, ''))}(?:\\.md)?[\`"'*)]*[,:]?\\s*(?:§+|sections?|step|part)?\\s*${escape(num)}(?![\\d.]*\\d)`, 'i').test(text);
}

/**
 * The table: one row per section of each instruction file, over every agent given.
 * `agents` are `{ id, session, label, record }`; `keyOf(path, cwd)` names a file the same way in
 * every session (a plugin's version, a worktree's folder); `skip(key, path)` leaves a file out.
 * Rows: `{ file, heading, chars, rules, loads: [{ agent, session, label, tokens, cost, trace, evidence }] , ...sums }`.
 */
export function sectionTable(agents, { keyOf = (p) => p, skip = () => false } = {}) {
  const written = new Set(agents.flatMap((a) => a.record.written.map((p) => keyOf(p, a.record.cwd))));
  // Pass 1: the sections, and in how many of them each name and each word stands.
  const files = new Map(); // key → Map(line → text), the last text seen for a line in one session
  const loaded = [];
  for (const a of agents) {
    for (const l of a.record.loads) {
      const key = keyOf(l.path, a.record.cwd);
      if (skip(key, l.path) || (l.via === 'read' && written.has(key))) continue;
      const own = `${a.session}\n${key}`;
      const lines = files.get(own) ?? new Map();
      for (const [n, t] of l.pairs) lines.set(n, t);
      files.set(own, lines);
      loaded.push({ a, l, key, own });
    }
  }
  const sections = new Map(); // `${key}\n${heading}` → { file, heading, text }
  const lineSection = new Map(); // own → Map(line → heading)
  for (const [own, lines] of files) {
    const key = own.slice(own.indexOf('\n') + 1);
    const where = new Map();
    const parts = sectionsOf([...lines].sort((x, y) => x[0] - y[0]));
    const times = new Map();
    for (const s of parts) times.set(s.heading, (times.get(s.heading) ?? 0) + 1);
    const count = new Map();
    const above = []; // the headings a section stands under
    for (const s of parts) {
      while (above.length && above.at(-1).level >= s.level) above.pop();
      // A heading the file repeats is told apart by the one above it, then by its number.
      const name = times.get(s.heading) > 1 && above.length ? `${above.at(-1).heading} › ${s.heading}` : s.heading;
      above.push(s);
      const n = (count.get(name) ?? 0) + 1;
      count.set(name, n);
      const heading = n > 1 ? `${name} (${n})` : name;
      for (const [line] of s.lines) where.set(line, heading);
      const id = `${key}\n${heading}`;
      const text = s.lines.map((x) => x[1]).join('\n');
      const had = sections.get(id);
      if (!had || text.length > had.text.length) sections.set(id, { file: key, heading, bare: s.heading, text });
    }
    lineSection.set(own, where);
  }
  const df = new Map();
  const wdf = new Map();
  for (const s of sections.values()) {
    s.names = namesOf(s.text);
    s.words = wordsOf(s.text);
    for (const n of s.names) df.set(n, (df.get(n) ?? 0) + 1);
    for (const w of s.words) wdf.set(w, (wdf.get(w) ?? 0) + 1);
  }
  for (const s of sections.values()) {
    const base = s.file.split('/').pop();
    s.names = [...s.names].filter((n) => df.get(n) <= 2 && n !== base && !s.file.endsWith(`/${n}`));
    s.words = [...s.words].filter((w) => wdf.get(w) === 1);
    s.rules = rulesIn(s.text);
  }

  // Pass 2: each agent's loads by section, their cost, and the trace in what it wrote afterwards.
  const rows = new Map();
  const perAgent = new Map(); // `${session}/${agent}\n${sectionId}` → { a, id, tokens, cost, turn }
  for (const { a, l, own, key } of loaded) {
    const where = lineSection.get(own);
    const chars = new Map();
    for (const [n, t] of l.pairs) chars.set(where.get(n), (chars.get(where.get(n)) ?? 0) + t.length + 1);
    const later = Math.max((l.until ?? a.record.turns) - l.turn - 1, 0);
    for (const [heading, c] of chars) {
      const id = `${key}\n${heading}`;
      const at = `${a.session}/${a.id}\n${id}`;
      const tokens = c / CHARS_PER_TOKEN;
      const e = perAgent.get(at) ?? { a, id, tokens: 0, cost: 0, turn: l.turn, reads: 0 };
      e.tokens += tokens;
      e.cost += tokens * (l.weight + later * COST_WEIGHTS.cacheRead);
      e.turn = Math.min(e.turn, l.turn);
      e.reads++;
      perAgent.set(at, e);
    }
  }
  const outputs = new Map();
  for (const e of perAgent.values()) {
    const s = sections.get(e.id);
    const okey = `${e.a.session}/${e.a.id}\n${e.turn}\n${s.file}`;
    if (!outputs.has(okey)) {
      // Reading the file itself further is no use of what it says.
      const base = s.file.split('/').pop();
      const text = e.a.record.output.filter((x) => x.turn > e.turn && !(x.tool === 'Read' && x.path?.endsWith(`/${base}`))).map((x) => x.text).join('\n');
      outputs.set(okey, { text, words: wordsOf(text) });
    }
    const out = outputs.get(okey);
    const names = s.names.filter((n) => out.text.includes(n));
    const cited = cites(out.text, s.file, s.bare);
    const words = s.words.filter((w) => out.words.has(w));
    const trace = names.length ? 'names' : cited ? 'cited' : words.length >= 3 && words.length >= 0.1 * s.words.length ? 'words' : 'none';
    const row = rows.get(e.id) ?? { file: s.file, heading: s.heading, chars: s.text.length, rules: s.rules, canTrace: s.names.length, loads: [] };
    row.loads.push({ agent: e.a.id, session: e.a.session, label: e.a.label, turn: e.turn, reads: e.reads, tokens: Math.round(e.tokens), cost: Math.round(e.cost), trace, evidence: [...names.slice(0, 4), ...(cited ? ['(cited)'] : []), ...(trace === 'words' ? words.slice(0, 5) : [])] });
    rows.set(e.id, row);
  }
  const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
  return [...rows.values()]
    .map((r) => {
      const none = r.loads.filter((l) => l.trace === 'none');
      return {
        ...r,
        cost: sum(r.loads, (l) => l.cost),
        untracedCost: sum(none, (l) => l.cost),
        agents: r.loads.length,
        sessions: new Set(r.loads.map((l) => l.session)).size,
        strong: r.loads.filter((l) => l.trace === 'names' || l.trace === 'cited').length,
        weak: r.loads.filter((l) => l.trace === 'words').length,
        none: none.length,
      };
    })
    .sort((x, y) => y.untracedCost - x.untracedCost);
}
