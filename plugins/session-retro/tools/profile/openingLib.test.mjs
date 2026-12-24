import { describe, expect, it } from 'vitest';

import { filesOf, openingRead, printedFiles } from './openingLib.mjs';

const read = (file_path, resultChars = 8000, extra = {}) => ({ name: 'Read', input: { file_path, ...extra }, resultChars, durationMs: 1000 });
const bash = (command, resultChars = 8000) => ({ name: 'Bash', input: { command }, resultChars, durationMs: 1000 });
const write = (chars) => ({ name: 'Write', input: { file_path: '/w/a.md', content: 'x'.repeat(chars) }, resultChars: 30, durationMs: 100 });

/** Model calls ten seconds apart, each four seconds long, the context growing by what the calls loaded. */
function log(turns, { start = 20_000 } = {}) {
  let context = start;
  return turns.map((calls, k) => {
    const t = { requestAt: k * 10_000, at: k * 10_000 + 4000, context, cacheWrite5m: 0, cacheWrite1h: 0, buckets: { cacheRead: context }, calls };
    context += calls.reduce((n, c) => n + Math.ceil((c.resultChars ?? 0) / 4), 0);
    return t;
  });
}

describe('printedFiles', () => {
  it('names the files a command prints, by the folder it stands in, a cd and a variable', () => {
    expect(printedFiles('cat docs/a.md docs/b.md', '/w')).toEqual(['/w/docs/a.md', '/w/docs/b.md']);
    expect(printedFiles("cd /p && sed -n '10,40p' docs/a.md; echo ---; sed -n 1,9p docs/b.md | head -5", '/w')).toEqual(['/p/docs/a.md', '/p/docs/b.md']);
    expect(printedFiles('R=/plug; cat "$R/docs/a.md"')).toEqual(['/plug/docs/a.md']);
    expect(printedFiles('R="/plug"; cat ${R}/docs/a.md')).toEqual(['/plug/docs/a.md']);
  });
  it('names none for a command that writes, searches or runs something', () => {
    expect(printedFiles('cat a.md > b.md', '/w')).toEqual([]);
    expect(printedFiles("cat > /w/b.md <<'EOF'\ncat docs/a.md\nEOF", '/w')).toEqual([]);
    expect(printedFiles('sed -i s/a/b/ a.md', '/w')).toEqual([]);
    expect(printedFiles('node scripts/check.mjs a.md', '/w')).toEqual([]);
    expect(printedFiles('npm test | tail -5', '/w')).toEqual([]);
  });
});

describe('filesOf', () => {
  it('leaves out a failed read and one that returned nothing', () => {
    expect(filesOf(read('/w/a.md'))).toEqual(['/w/a.md']);
    expect(filesOf({ ...read('/w/a.md'), isError: true })).toBeNull();
    expect(filesOf(read('/w/a.md', 0))).toBeNull();
  });
});

describe('openingRead', () => {
  it('counts the reads before the work, their time, and what sending the context again cost', () => {
    const o = openingRead(log([[read('/w/a.md')], [read('/w/b.md')], [bash('cat /w/c.md')], [write(9000)], [read('/w/d.md')], [bash('npm test', 100)]]));
    expect(o).toEqual({ turns: 3, ms: 15_000, files: ['/w/a.md', '/w/b.md', '/w/c.md'], tokens: 6000, resent: 4600, carried: 1800, later: 3 });
  });
  it('counts reads that share a call once', () => {
    const o = openingRead(log([[read('/w/a.md'), read('/w/b.md'), read('/w/c.md')], [write(9000)]]));
    expect(o).toMatchObject({ turns: 1, ms: 5000, resent: 0, tokens: 6000 });
  });
  it('goes on past one short note and a few calls that read nothing, and ends at a second note, an agent started, or a long stretch without a read', () => {
    const quiet = [bash('git status', 100)];
    expect(openingRead(log([[read('/w/a.md')], [write(100)], quiet, [read('/w/b.md')], [write(100)], [read('/w/c.md')]])).turns).toBe(2);
    expect(openingRead(log([[read('/w/a.md')], [{ name: 'Agent', input: {}, resultChars: 900 }], [read('/w/b.md')]])).turns).toBe(1);
    expect(openingRead(log([[read('/w/a.md')], ...Array(7).fill(quiet), [read('/w/b.md')]])).turns).toBe(1);
  });
  it('prices what was loaded at the write price where a later call wrote the context again', () => {
    const turns = log([[read('/w/a.md', 40_000)], [write(9000)], [bash('npm test', 100)]]);
    turns[2].cacheWrite5m = turns[2].context;
    expect(openingRead(turns).carried).toBe(Math.round(10_000 * 0.1 + 10_000 * 1.25));
  });
  it('is null for an agent that read nothing first', () => {
    expect(openingRead(log([[write(9000)], [read('/w/a.md')]]))).toBeNull();
    expect(openingRead([])).toBeNull();
  });
});
