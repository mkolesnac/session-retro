import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { cleanup, tempDir } from '../tests/helpers.mjs';
import { expandGlob, globToRegExp, literalPrefix, matchGlob } from './glob.mjs';

afterAll(cleanup);

describe('matchGlob', () => {
  test('* stays inside one segment', () => {
    expect(matchGlob('runs/*/run.json', 'runs/2025-01-02/run.json')).toBe(true);
    expect(matchGlob('runs/*/run.json', 'runs/a/b/run.json')).toBe(false);
    expect(matchGlob('runs/*/run.json', 'runs/run.json')).toBe(false);
    expect(matchGlob('*.json', 'a.json')).toBe(true);
    expect(matchGlob('*.json', 'dir/a.json')).toBe(false);
  });

  test('** crosses segments, and may be none', () => {
    expect(matchGlob('batches/**/manifest.json', 'batches/manifest.json')).toBe(true);
    expect(matchGlob('batches/**/manifest.json', 'batches/a/manifest.json')).toBe(true);
    expect(matchGlob('batches/**/manifest.json', 'batches/a/b/c/manifest.json')).toBe(true);
    expect(matchGlob('batches/**/manifest.json', 'other/a/manifest.json')).toBe(false);
    expect(matchGlob('docs/**', 'docs/a/b.md')).toBe(true);
    expect(matchGlob('**/run.json', 'x/y/run.json')).toBe(true);
  });

  test('? is one character, and a dot is a dot', () => {
    expect(matchGlob('run?.json', 'run1.json')).toBe(true);
    expect(matchGlob('run?.json', 'run12.json')).toBe(false);
    expect(matchGlob('a.json', 'axjson')).toBe(false);
    expect(matchGlob('.hidden/*.json', '.hidden/a.json')).toBe(true);
  });

  test('a leading ./ is ignored and regular-expression characters are literal', () => {
    expect(matchGlob('./runs/*.json', 'runs/a.json')).toBe(true);
    expect(matchGlob('a+b/(x)/*.json', 'a+b/(x)/c.json')).toBe(true);
    expect(globToRegExp('a/b').test('a/b')).toBe(true);
  });
});

describe('literalPrefix', () => {
  test('is the folder a pattern starts in', () => {
    expect(literalPrefix('runs/*/run.json')).toBe('runs');
    expect(literalPrefix('.claude/runs/*/run.json')).toBe('.claude/runs');
    expect(literalPrefix('**/run.json')).toBe('');
    expect(literalPrefix('runs/one.json')).toBe('runs');
  });
});

describe('expandGlob', () => {
  function tree() {
    const root = tempDir('sr-glob-');
    const put = (rel, text = '{}') => {
      mkdirSync(join(root, rel, '..'), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    put('runs/a/run.json');
    put('runs/b/run.json');
    put('runs/b/notes.md');
    put('runs/b/deep/run.json');
    put('batches/x/y/manifest.json');
    put('batches/manifest.json');
    put('node_modules/pkg/runs/c/run.json');
    put('.claude/worktrees/w/runs/a/run.json');
    put('.claude/runs/d/run.json');
    return root;
  }

  test('finds the files a pattern matches, sorted, relative to the root', () => {
    const root = tree();
    expect(expandGlob(root, 'runs/*/run.json')).toEqual(['runs/a/run.json', 'runs/b/run.json']);
    expect(expandGlob(root, 'batches/**/manifest.json')).toEqual(['batches/manifest.json', 'batches/x/y/manifest.json']);
    expect(expandGlob(root, '.claude/runs/*/run.json')).toEqual(['.claude/runs/d/run.json']);
    expect(expandGlob(root, 'runs/b/notes.md')).toEqual(['runs/b/notes.md']);
  });

  test('never enters node_modules or a worktree folder, and a missing folder gives nothing', () => {
    const root = tree();
    expect(expandGlob(root, '**/run.json')).toEqual(['.claude/runs/d/run.json', 'runs/a/run.json', 'runs/b/deep/run.json', 'runs/b/run.json']);
    expect(expandGlob(root, 'nothing/*/run.json')).toEqual([]);
  });
});
