import { describe, expect, it } from 'vitest';

import { agentSteps, readOf, stepChain, writtenFiles } from './timelineLib.mjs';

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
});

describe('agentSteps', () => {
  it('groups each parent\'s agents into steps, agents that ran at the same time sharing one', () => {
    const [{ parent, steps }] = agentSteps([
      { id: 'lead', label: 'Lead', parent: 'main', firstTs: min(0), lastTs: min(60), calls: [] },
      agent('a', 1, 10),
      agent('b', 2, 12),
      agent('c', 13, 20),
      agent('d', 21, 30),
    ]);
    expect(parent.label).toBe('Lead');
    expect(steps.map((s) => s.agents.map((a) => a.id))).toEqual([['a', 'b'], ['c'], ['d']]);
    expect(steps[0]).toMatchObject({ startTs: min(1), endTs: min(12) });
  });
  it('leaves out a parent with a single agent, and agents with no time', () => {
    expect(agentSteps([agent('a', 1, 10), agent('x', NaN, NaN, [], 'other'), agent('y', 1, 2, [], 'other')])).toEqual([]);
  });
});

describe('stepChain', () => {
  it("gives each step's time, the gap before it and the earlier steps whose files it read", () => {
    // A plan, then three trail pages that each read only the plan, then a check that reads the three pages.
    const plan = agent('plan', 0, 8, [write('/w/plan.md')]);
    const pages = ['tarn', 'ridge', 'beck'].map((t, i) => agent(t, 10 + i * 15, 22 + i * 15, [read('/w/plan.md'), write(`/w/guide/${t}.md`)]));
    const check = agent('check', 60, 70, [read('/w/guide/tarn.md'), read('/w/guide/ridge.md'), read('/w/guide/beck.md')]);
    const [{ steps }] = agentSteps([plan, ...pages, check]);
    const chain = stepChain(steps);
    expect(chain.rows.map((r) => r.readsFrom)).toEqual([[], [0], [0], [0], [1, 2, 3]]);
    expect(chain.rows.map((r) => r.gapMs / 60e3)).toEqual([0, 2, 3, 3, 8]);
    expect(chain.spanMs / 60e3).toBe(70);
    expect(chain.busyMs / 60e3).toBe(8 + 36 + 10);
    expect(chain.longestMs / 60e3).toBe(12);
  });
  it("counts a script's output the agent read back as a file it made, and an input it read before as none", () => {
    const manifest = agent('manifest', 0, 4, [{ name: 'Bash', input: { command: 'node scripts/manifest.mjs PN-22' } }, read('/w/pack/manifest.json')]);
    const tiles = agent('tiles', 5, 19, [read('/w/pack/manifest.json'), { name: 'Bash', input: { command: 'node scripts/tiles.mjs PN-22' } }, read('/w/pack/manifest.json'), { name: 'Glob', input: { pattern: '*', path: '/w/pack/tiles/' } }]);
    expect([...writtenFiles(tiles)]).toEqual(['/w/pack/tiles']);
    const [{ steps }] = agentSteps([manifest, tiles]);
    expect(stepChain(steps).rows[1].readsFrom).toEqual([0]);
  });
  it('does not count a file an agent wrote itself before reading it as a reading of the step before', () => {
    const a = agent('a', 0, 5, [write('/w/notes.md')]);
    const b = agent('b', 6, 10, [write('/w/notes.md'), read('/w/notes.md')]);
    const [{ steps }] = agentSteps([a, b]);
    expect(stepChain(steps).rows[1].reads).toEqual([]);
  });
});
