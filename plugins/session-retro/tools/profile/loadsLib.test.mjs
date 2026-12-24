import { describe, expect, it } from 'vitest';

import { loadsByFile, loadsOf, namedLines, numberedLines, plainLines, pluginFile, printedMarkdown, sectionsOf, unbundled } from './loadsLib.mjs';

const GUIDE = [
  '# The trail guide', // 1
  '', // 2
  '## 1. Drawing the map', // 3
  `Draw every hut. ${'x'.repeat(3000)}`, // 4
  '## 2. Huts and water', // 5
  '- **Every hut is listed.** Never leave one out.', // 6
  '  - also the closed ones', // 7
  '- **Water by month.** Springs dry up.', // 8
  '### 2.1 Winter huts', // 9
  `Closed from November. ${'y'.repeat(3000)}`, // 10
  '## 3. The report', // 11
  'One line.', // 12
].join('\n');
const guide = new Map(plainLines(GUIDE));
const at = (set) => [...set].sort((a, b) => a - b);

describe('sectionsOf', () => {
  it('ends a section at the next heading of its level, and takes no comment in a fenced block for a heading', () => {
    expect(sectionsOf(plainLines(GUIDE)).map((s) => [s.heading, s.from, s.to])).toEqual([['The trail guide', 1, 12], ['1. Drawing the map', 3, 4], ['2. Huts and water', 5, 10], ['2.1 Winter huts', 9, 10], ['3. The report', 11, 12]]);
    expect(sectionsOf(plainLines('# A\n```\n# no heading\n```\n## B')).map((s) => s.heading)).toEqual(['A', 'B']);
  });
});

describe('the lines a call loaded', () => {
  it('takes the numbers from a Read result', () => {
    expect(numberedLines('     7\ta\n     8\tb')).toEqual([[7, 'a'], [8, 'b']]);
  });
  it('takes a bundle apart into its files, and a diff header for none', () => {
    expect(unbundled('/tmp/part-01.md', plainLines('===== docs/huts.md =====\n# Huts\n<!-- docs/maps.md -->\n# Maps'))).toEqual([
      { path: 'docs/huts.md', pairs: [[1, '# Huts']], bundle: '/tmp/part-01.md' },
      { path: 'docs/maps.md', pairs: [[1, '# Maps']], bundle: '/tmp/part-01.md' },
    ]);
    expect(unbundled('a.md', plainLines('--- a/docs/huts.md\ntext'))).toHaveLength(1);
  });
  it('reads the shell commands whose output it can tell apart', () => {
    expect(printedMarkdown("sed -n '20,21p' docs/a.md", 'x\ny', '/n')).toEqual([{ path: '/n/docs/a.md', pairs: [[20, 'x'], [21, 'y']] }]);
    expect(printedMarkdown("cd /n/docs && sed -n '2,3p;9p' a.md && sed -n '5,6p' b.md", 'x\ny\nz\nq\nr')).toEqual([
      { path: '/n/docs/a.md', pairs: [[2, 'x'], [3, 'y'], [9, 'z']] },
      { path: '/n/docs/b.md', pairs: [[5, 'q'], [6, 'r']] },
    ]);
    expect(printedMarkdown('cat a.md; echo "== b"; cat b.md', 'x\n== b\ny')).toEqual([{ path: 'a.md', pairs: [[1, 'x']] }, { path: 'b.md', pairs: [[1, 'y']] }]);
  });
  it('gives up on a pipe, a variable, several files in one cat and two texts with nothing between them', () => {
    for (const c of ['cat a.md | grep hut', 'cat $D/a.md', 'cat a.md b.md', 'cat a.md; cat b.md', 'for f in *.md; do cat $f; done']) expect(printedMarkdown(c, 'x\ny'), c).toBe(null);
  });
});

describe('namedLines', () => {
  const named = (brief) => namedLines(brief, '/n/docs/guide.md', guide);
  it('finds a section by its number or its heading, with what stands under it', () => {
    expect(at(named('Follow docs/guide.md § 2.'))).toEqual([5, 6, 7, 8, 9, 10]);
    expect(at(named('Follow docs/guide.md, sections 1 and 3, then report.'))).toEqual([3, 4, 11, 12]);
    expect(at(named('Follow "Winter huts" in docs/guide.md.'))).toEqual([9, 10]);
  });
  it('finds a bullet by its quoted words, and a line range', () => {
    expect(at(named('Read "Every hut is listed" in docs/guide.md.'))).toEqual([6, 7]);
    expect(at(named('Read docs/guide.md:3-4'))).toEqual([3, 4]);
    expect(at(named('Read docs/guide.md, lines 11 to 12'))).toEqual([11, 12]);
  });
  it('keeps to the file the passage is named with', () => {
    expect(named('Read docs/guide.md first. Then docs/maps.md § 2.')).toBe(null);
    expect(named('Read docs/trail-guide.md § 2.')).toBe(null);
  });
  it('knows a brief that asks for the whole file', () => {
    expect(named('Read docs/guide.md in full, above all § 2.')).toBe('whole');
    expect(named('Read the whole of docs/guide.md.')).toBe('whole');
  });
});

describe('loadsOf and loadsByFile', () => {
  const load = (over) => ({ path: '/n/docs/guide.md', how: 'read', pairs: plainLines(GUIDE), price: 2, ...over });
  it('prices what was loaded, and what was read beside the passage the brief named', () => {
    const [row] = loadsOf({ loads: [load()] }, { briefs: ['Follow docs/guide.md § 3.'] });
    expect(row).toMatchObject({ file: '/n/docs/guide.md', loads: 1, chars: GUIDE.length + 1, cost: Math.round((GUIDE.length + 1) / 2) });
    expect(row.past.chars + row.past.named).toBe(row.chars);
    expect(row.past.named).toBeLessThan(40);
  });
  it('lists no reading past a brief that names no passage, or most of what was read', () => {
    expect(loadsOf({ loads: [load()] }, { briefs: ['Follow docs/guide.md.'] })[0].past).toBe(null);
    expect(loadsOf({ loads: [load()] }, { briefs: ['Follow docs/guide.md § 1 and 2.'] })[0].past).toBe(null);
  });
  it('leaves out what the run wrote', () => {
    expect(loadsOf({ loads: [load()] }, { skip: (p) => p.endsWith('guide.md') })).toEqual([]);
  });
  it('adds a file up over its agents and its copies', () => {
    const of = (id, file) => ({ id, instructions: loadsOf({ loads: [load({ path: file })] }) });
    const rows = loadsByFile([of('a', '/n/docs/guide.md'), of('b', '/n/.claude/worktrees/w/docs/guide.md')], { nameOf: () => 'docs/guide.md' });
    expect(rows).toHaveLength(1);
    expect(rows[0].agents.map((x) => x.id)).toEqual(['a', 'b']);
  });
  it('names a plugin\'s file without its version', () => {
    expect(pluginFile('/home/u/.claude/plugins/cache/market/trail-tools/0a1b2c/docs/maps.md')).toBe('[trail-tools] docs/maps.md');
    expect(pluginFile('/n/docs/maps.md')).toBe(null);
  });
});
