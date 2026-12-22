import { describe, expect, it } from 'vitest';

import { longestChain, readOf, runTime, writtenFiles } from './timelineLib.mjs';

const min = (m) => Date.parse('2026-11-30T09:00:00Z') + m * 60e3;
const write = (file_path) => ({ name: 'Write', input: { file_path } });
const read = (file_path) => ({ name: 'Read', input: { file_path } });
const agent = (id, from, to, calls = [], parent = 'lead') => ({ id, label: id, parent, firstTs: min(from), lastTs: min(to), calls });

describe('writtenFiles / readOf', () => {
  it('finds the files an agent wrote, and those of them another read, by path, by folder or in a command', () => {
    const builder = agent('b', 0, 5, [write('/w/guide/plan.md'), { name: 'Edit', input: { file_path: '/w/guide/tokens.css' } }]);
    expect([...writtenFiles(builder)]).toEqual(['/w/guide/plan.md', '/w/guide/tokens.css']);
    const files = writtenFiles(builder);
    expect([...readOf(agent('r', 6, 9, [read('/w/guide/plan.md')]), files)]).toEqual(['/w/guide/plan.md']);
    expect([...readOf(agent('g', 6, 9, [{ name: 'Grep', input: { pattern: 'x', path: '/w/guide' } }]), files)]).toEqual(['/w/guide/plan.md', '/w/guide/tokens.css']);
    expect([...readOf(agent('s', 6, 9, [{ name: 'Bash', input: { command: 'node scripts/check.mjs guide/tokens.css' } }]), files)]).toEqual(['/w/guide/tokens.css']);
    expect([...readOf(agent('n', 6, 9, [read('/w/src/app.ts')]), files)]).toEqual([]);
  });
  it("counts a script's output the agent read back as a file it made when a command named it, and an input it read before as none", () => {
    const tiles = agent('tiles', 5, 19, [read('/w/pack/manifest.json'), { name: 'Bash', input: { command: 'node scripts/tiles.mjs --out pack/tiles' } }, read('/w/pack/manifest.json'), { name: 'Glob', input: { pattern: '*', path: '/w/pack/tiles/' } }, read('/w/docs/CLAUDE.md')]);
    // The tiles folder the command named is its output; the manifest read before it and a doc no command names are inputs.
    expect([...writtenFiles(tiles)]).toEqual(['/w/pack/tiles']);
  });
  it('counts no file a command only read, and a file a command sent its output to', () => {
    const plan = agent('plan', 0, 9, [
      { name: 'Bash', input: { command: 'grep -n Phase work/build-phases.md && wc -l work/brief.md' } },
      read('/w/work/build-phases.md'),
      { name: 'Bash', input: { command: 'node scripts/score.mjs page.html > work/score.txt' } },
      read('/w/work/score.txt'),
      { name: 'Bash', input: { command: 'node scripts/shots.mjs -o out/shots' } },
      read('/w/out/shots/home.png'),
    ]);
    expect([...writtenFiles(plan)]).toEqual(['/w/work/score.txt', '/w/out/shots/home.png']);
  });
});

describe('longestChain', () => {
  const main = (to, calls = []) => ({ id: 'main', label: 'main', parent: null, firstTs: min(0), lastTs: min(to), calls });
  it('walks back from the end through what the run waited on, across leads, leaving out a long agent beside it', () => {
    // main: a lead that lives the whole run, a setup lead (two agents in a row), then a page lead:
    // a long writer, and beside it a reader that read the draft, then a look agent that read nothing of the reader's.
    const chain = longestChain([
      main(100),
      agent('whole', 0, 100, [], 'main'),
      agent('end', 99, 100, [], 'whole'),
      agent('setup', 1, 30, [], 'main'),
      agent('capture', 2, 10, [write('/w/capture/home.png')], 'setup'),
      agent('crops', 11, 29, [read('/w/capture/home.png'), write('/w/crops/bar.png')], 'setup'),
      agent('page', 31, 99, [], 'main'),
      agent('writer', 32, 90, [write('/w/copy/draft.md')], 'page'),
      agent('reader', 40, 60, [read('/w/copy/draft.md'), write('/w/copy/reading.md')], 'page'),
      agent('looks', 61, 98, [write('/w/looks/a.md')], 'page'),
    ]);
    expect(chain.rows.map((r) => `${r.agent.id}:${r.before ?? '-'}`)).toEqual(['capture:-', 'crops:reads', 'reader:none seen', 'looks:none seen', 'end:none seen']);
    expect(chain.onChain).toBe(5);
    expect(chain.beside).toBe(1);
    const reader = chain.rows.find((r) => r.agent.id === 'reader');
    expect(reader.gapMs / 60e3).toBe(11);
    expect(reader.during.map((a) => a.id)).toEqual(['writer']);
    expect(chain.rows.find((r) => r.agent.id === 'end').during.map((a) => a.id)).toEqual([]);
    expect(chain.spanMs / 60e3).toBe(100);
  });
  it('leaves files both edit out of what it read of the one before', () => {
    const phase = (n, from, to) => agent(`p${n}`, from, to, [read('/w/plan.md'), read('/w/site/styles.css'), { name: 'Edit', input: { file_path: '/w/site/styles.css' } }, write(`/w/site/part${n}.html`)], 'main');
    const plan = agent('plan', 1, 5, [write('/w/plan.md')], 'main');
    const chain = longestChain([main(40), plan, phase(1, 6, 15), phase(2, 16, 25), phase(3, 26, 35)]);
    expect(chain.rows.map((r) => r.before)).toEqual([null, 'reads', 'none seen', 'none seen']);
    expect(chain.rows[2].shared).toEqual(['/w/site/styles.css']);
    expect(chain.rows[1].reads).toEqual(['/w/plan.md']);
  });
  it('is empty when the main thread has no time', () => {
    expect(longestChain([agent('a', 1, 2)]).rows).toEqual([]);
  });
});

describe('runTime', () => {
  const main = (to, userWaits) => ({ id: 'main', parent: null, firstTs: min(0), lastTs: min(to), userWaits: userWaits.map(([a, b]) => [min(a), min(b)]) });
  const minutes = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v / 60e3]));
  it('leaves out the waits on the user, counting two that overlap once', () => {
    expect(minutes(runTime([main(100, [[10, 30], [20, 40]])]))).toEqual({ wallMs: 100, waitMs: 30, runMs: 70 });
  });
  it('keeps the part of a wait in which an agent worked, but not one in which a lead only waited', () => {
    const agents = [main(100, [[10, 50]]), agent('lead', 5, 95, [], 'main'), agent('writer', 20, 35)];
    expect(minutes(runTime(agents))).toEqual({ wallMs: 100, waitMs: 25, runMs: 75 });
  });
  it('is zero with no agent that has a time', () => {
    expect(runTime([])).toEqual({ wallMs: 0, waitMs: 0, runMs: 0 });
  });
});
