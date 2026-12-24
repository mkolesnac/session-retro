import { describe, expect, it } from 'vitest';

import { filesIn, loadsByFile, loadsOf, numberedLine, pluginFile, printedMarkdown } from './loadsLib.mjs';

describe('filesIn', () => {
  it('counts the file\'s own characters in a Read result, not the line numbers or what the tool added', () => {
    expect(filesIn('/n/huts.md', '     7\tabc\n     8\tde\n\n<system-reminder>x</system-reminder>', numberedLine)).toEqual([{ path: '/n/huts.md', chars: 7, bundle: false }]);
  });
  it('takes a bundle apart into its files, and a diff header for none', () => {
    expect(filesIn('/tmp/part-01.md', '===== docs/huts.md =====\n# Huts\n<!-- docs/maps.md -->\n# Maps')).toEqual([
      { path: 'docs/huts.md', chars: 7, bundle: true },
      { path: 'docs/maps.md', chars: 7, bundle: true },
    ]);
    expect(filesIn('a.md', '--- a/docs/huts.md\ntext')).toHaveLength(1);
  });
});

describe('printedMarkdown', () => {
  it('reads the shell commands whose output it can tell apart', () => {
    expect(printedMarkdown("sed -n '20,21p' docs/a.md", 'x\ny', '/n')).toEqual([{ path: '/n/docs/a.md', text: 'x\ny' }]);
    expect(printedMarkdown("cd /n/docs && sed -n '2,3p;9p' a.md && sed -n '5,6p' b.md", 'x\ny\nz\nq\nr')).toEqual([
      { path: '/n/docs/a.md', text: 'x\ny\nz' },
      { path: '/n/docs/b.md', text: 'q\nr' },
    ]);
    expect(printedMarkdown('cat a.md; echo "== b"; cat b.md', 'x\n== b\ny')).toEqual([{ path: 'a.md', text: 'x' }, { path: 'b.md', text: 'y' }]);
  });
  it('gives up on a pipe, a variable, several files in one cat and two texts with nothing between them', () => {
    for (const c of ['cat a.md | grep hut', 'cat $D/a.md', 'cat a.md b.md', 'cat a.md; cat b.md', 'for f in *.md; do cat $f; done']) expect(printedMarkdown(c, 'x\ny'), c).toBe(null);
  });
});

describe('loadsOf and loadsByFile', () => {
  const load = (over) => ({ path: '/n/docs/guide.md', how: 'read', chars: 400, price: 2, ...over });
  it('adds a file\'s pieces up, each at the price it was carried for', () => {
    expect(loadsOf([load(), load({ chars: 800, price: 3 }), load({ path: '/n/docs/maps.md', chars: 40 })])).toEqual([
      { file: '/n/docs/guide.md', how: 'read', loads: 2, chars: 1200, cost: 800 },
      { file: '/n/docs/maps.md', how: 'read', loads: 1, chars: 40, cost: 20 },
    ]);
  });
  it('leaves out what the caller skips', () => {
    expect(loadsOf([load()], { skip: (p) => p.endsWith('guide.md') })).toEqual([]);
  });
  it('adds a file up over its agents and its copies', () => {
    const of = (id, path, price) => ({ id, instructions: loadsOf([load({ path, price })]) });
    const rows = loadsByFile([of('a', '/n/docs/guide.md', 1), of('b', '/n/.claude/worktrees/w/docs/guide.md', 5)], { nameOf: () => 'docs/guide.md' });
    expect(rows).toEqual([{ file: 'docs/guide.md', how: 'read', chars: 800, cost: 600, agents: [{ id: 'b', chars: 400, cost: 500 }, { id: 'a', chars: 400, cost: 100 }] }]);
  });
  it('names a plugin\'s file without its version', () => {
    expect(pluginFile('/home/u/.claude/plugins/cache/market/trail-tools/0a1b2c/docs/maps.md')).toBe('[trail-tools] docs/maps.md');
    expect(pluginFile('/n/docs/maps.md')).toBe(null);
  });
});
