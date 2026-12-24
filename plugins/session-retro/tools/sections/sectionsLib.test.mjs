import { describe, expect, it } from 'vitest';

import { agentRecord, cites, namesOf, numberedLines, printedMarkdown, sectionTable, sectionsOf, unbundled } from './sectionsLib.mjs';

const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
let n = 0;
const reply = (...content) => ({ type: 'assistant', message: { id: `m${++n}`, usage, content } });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
const result = (id, content) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
const numbered = (text, from = 1) => text.split('\n').map((t, i) => `${String(from + i).padStart(6)}\t${t}`).join('\n');

const GUIDE = ['# Trail guide', 'Intro.', '## 1. Drawing the map', 'Run `node scripts/draw-map.mjs`.', '## 2. Huts and water', 'Never leave a hut out of the list.'].join('\n');

describe('sectionsOf', () => {
  it('splits at headings, not at a comment in a fenced block', () => {
    const s = sectionsOf([[1, '# A'], [2, '```'], [3, '# not a heading'], [4, '```'], [5, '## B']]);
    expect(s.map((x) => [x.heading, x.lines.length])).toEqual([['A', 4], ['B', 1]]);
  });
  it('keeps text before the first heading as (top)', () => {
    expect(sectionsOf([[3, 'text'], [4, '# A']]).map((x) => x.heading)).toEqual(['(top)', 'A']);
  });
});

describe('what an agent loaded', () => {
  it('reads numbered lines and the shell commands that print one file', () => {
    expect(numberedLines(numbered('a\nb', 7))).toEqual([[7, 'a'], [8, 'b']]);
    expect(printedMarkdown("sed -n '20,40p' docs/guide.md")).toEqual({ path: 'docs/guide.md', start: 20 });
    expect(printedMarkdown('cat docs/guide.md | grep hut')).toBe(null);
  });
  it('takes a bundle apart into the files in it, each from its own first line', () => {
    const parts = unbundled('/tmp/part-01.md', [[1, '===== docs/huts.md ====='], [2, '# Huts'], [3, '===== docs/maps.md ====='], [4, '# Maps']]);
    expect(parts).toEqual([{ path: 'docs/huts.md', pairs: [[1, '# Huts']], bundle: '/tmp/part-01.md' }, { path: 'docs/maps.md', pairs: [[1, '# Maps']], bundle: '/tmp/part-01.md' }]);
    expect(unbundled('a.md', [[1, '# A'], [2, 'see docs/maps.md']])).toEqual([{ path: 'a.md', pairs: [[1, '# A'], [2, 'see docs/maps.md']] }]);
  });
  it('drops a load at a compaction', () => {
    const r = agentRecord([reply(use('r', 'Read', { file_path: '/n/guide.md' })), result('r', numbered(GUIDE)), reply(), { type: 'system', subtype: 'compact_boundary' }, reply()]);
    expect(r.loads).toMatchObject([{ path: '/n/guide.md', turn: 1, until: 2 }]);
  });
});

describe('namesOf and cites', () => {
  it('keeps names that could be run or opened, not everyday words', () => {
    expect([...namesOf('Use `hut` or `node scripts/draw-map.mjs` and [maps](docs/maps.md).')].sort()).toEqual(['docs/maps.md', 'node scripts/draw-map.mjs', 'scripts/draw-map.mjs']);
  });
  it('knows a section by its heading or its number, and not another number', () => {
    expect(cites('see guide.md § 2 for this', 'docs/guide.md', '2. Huts and water')).toBe(true);
    expect(cites('see guide.md § 2.1 for this', 'docs/guide.md', '2. Huts and water')).toBe(false);
    expect(cites('as "Huts and water" says', 'docs/guide.md', '2. Huts and water')).toBe(true);
  });
});

describe('sectionTable', () => {
  const lines = [reply(use('a', 'Read', { file_path: '/n/guide.md' })), result('a', numbered(GUIDE)), reply(use('b', 'Bash', { command: 'node scripts/draw-map.mjs' })), reply({ type: 'text', text: 'Done.' })];
  const agent = (over) => ({ id: 'a1', session: 's1', label: 'draw', record: agentRecord(lines), ...over });
  const row = (rows, h) => rows.find((r) => r.heading.includes(h));

  it('gives the section whose command ran a trace, and the others none', () => {
    const rows = sectionTable([agent()]);
    expect(row(rows, 'Drawing')).toMatchObject({ strong: 1, none: 0, untracedCost: 0 });
    expect(row(rows, 'Huts')).toMatchObject({ strong: 0, none: 1, rules: 1 });
  });
  it('adds agents and sessions up under one name of the file', () => {
    const rows = sectionTable([agent(), agent({ session: 's2' })], { keyOf: () => 'guide.md' });
    expect(row(rows, 'Huts')).toMatchObject({ agents: 2, sessions: 2, file: 'guide.md' });
  });
  it('leaves out a file an agent of the run wrote', () => {
    const writer = agentRecord([reply(use('w', 'Write', { file_path: '/n/guide.md', content: 'x' }))]);
    expect(sectionTable([agent(), agent({ id: 'w', record: writer })])).toEqual([]);
  });
});
