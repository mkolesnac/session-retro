import { describe, expect, it } from 'vitest';

import { findStalls, longestChain, questionWaits, readOf, runTime, writtenFiles } from './timelineLib.mjs';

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
  it('takes an agent that ended and was started again as one entry for each stretch it worked', () => {
    const check = { ...agent('check', 5, 90, [], 'main'), quiet: [{ from: min(15), to: min(80), out: 0, idle: true }] };
    const chain = longestChain([main(100), check, agent('page', 16, 79, [], 'main')]);
    expect(chain.rows.map((r) => [r.agent.id, r.durationMs / 60e3])).toEqual([['check', 10], ['page', 63], ['check', 10]]);
    expect([chain.onChain, chain.beside]).toEqual([2, 0]);
  });
  it('is empty when the main thread has no time', () => {
    expect(longestChain([agent('a', 1, 2)]).rows).toEqual([]);
  });
});

describe('runTime', () => {
  const main = (to, userWaits) => ({ id: 'main', parent: null, firstTs: min(0), lastTs: min(to), userWaits: userWaits.map(([a, b]) => [min(a), min(b)]) });
  const minutes = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, v / 60e3]));
  it('leaves out the waits on the user, counting two that overlap once', () => {
    expect(minutes(runTime([main(100, [[10, 30], [20, 40]])]))).toEqual({ wallMs: 100, waitMs: 30, stallMs: 0, runMs: 70 });
  });
  it('keeps the part of a wait in which an agent worked, but not one in which a lead only waited', () => {
    const agents = [main(100, [[10, 50]]), agent('lead', 5, 95, [], 'main'), agent('writer', 20, 35)];
    expect(minutes(runTime(agents))).toEqual({ wallMs: 100, waitMs: 25, stallMs: 0, runMs: 75 });
  });
  it('is zero with no agent that has a time', () => {
    expect(runTime([])).toEqual({ wallMs: 0, waitMs: 0, stallMs: 0, runMs: 0 });
  });
});

/** A main thread or an agent with stretches in which its transcript got no line: `[from, to, fields]` in minutes. */
const quietly = (a, ...quiet) => ({ ...a, quiet: quiet.map(([from, to, f = {}]) => ({ from: min(from), to: min(to), out: 0, idle: false, ...f })) });
const mainThread = (to, f = {}) => ({ id: 'main', label: 'main', parent: null, firstTs: min(0), lastTs: min(to), calls: [], prompts: [{ ts: min(0), text: '/trail-book' }], userWaits: [], ...f });
const inMinutes = (stalls) => stalls.map(([from, to]) => [(from - min(0)) / 60e3, (to - min(0)) / 60e3]);
const call = (name, from, took, f = {}) => ({ id: `${name}${from}`, name, input: {}, startedAt: min(from), durationMs: took === null ? null : took * 60e3, ...f });

describe('findStalls', () => {
  it('finds where every transcript is silent at once, and leaves it out of the run time and the chain', () => {
    const agents = [quietly(mainThread(200), [5, 195]), quietly(agent('maps', 5, 195, [], 'main'), [20, 60], [70, 150]), quietly(agent('text', 5, 100, [], 'main'), [15, 90])];
    // maps 20-60 and 70-150; text 15-90, and after its end at 100 it is silent for good; it wrote at 90 and 100.
    const stalls = findStalls(agents);
    expect(inMinutes(stalls)).toEqual([[20, 60], [70, 90], [100, 150]]);
    expect(runTime(agents, stalls)).toEqual({ wallMs: 200 * 60e3, waitMs: 0, stallMs: 110 * 60e3, runMs: 90 * 60e3 });
    const [maps] = longestChain(agents, 'main', { stalls }).rows;
    expect([maps.agent.id, maps.durationMs / 60e3, maps.stalledMs / 60e3]).toEqual(['maps', 80, 110]);
  });
  it('is none for a wait on the user, whose agents have ended or wait to be started again', () => {
    const away = { userWaits: [[min(30), min(600)]] };
    expect(findStalls([quietly(mainThread(620, away), [30, 600]), agent('text', 5, 29, [], 'main')])).toEqual([]);
    expect(findStalls([quietly(mainThread(620, away), [30, 600]), quietly(agent('text', 5, 610, [], 'main'), [29, 602, { idle: true }])])).toEqual([]);
  });
  it('is one in an agent at work while the user is away: the computer slept over both', () => {
    const agents = [quietly(mainThread(620, { userWaits: [[min(30), min(600)]] }), [30, 600]), quietly(agent('text', 5, 610, [], 'main'), [40, 598])];
    const stalls = findStalls(agents);
    expect(inMinutes(stalls)).toEqual([[40, 598]]);
    expect(runTime(agents, stalls).runMs / 60e3).toBe(62);
  });
  it('is a wait on the user while a question is open, even beside an agent that goes on after the answer', () => {
    const q = call('AskUserQuestion', 30, 27);
    const agents = [quietly(mainThread(100, { calls: [q], userWaits: [[min(30), min(57)]] }), [30, 57]), quietly(agent('lead', 5, 90, [], 'main'), [29, 58])];
    expect(findStalls(agents)).toEqual([]);
    expect(runTime(agents)).toEqual({ wallMs: 100 * 60e3, waitMs: 27 * 60e3, stallMs: 0, runMs: 73 * 60e3 });
  });
  it('finds a night of short silences, each ended by a line written as the computer woke for a moment', () => {
    const night = Array.from({ length: 20 }, (_, k) => [10 + k * 7, 16.5 + k * 7]);
    const stalls = findStalls([quietly(mainThread(200), ...night)]);
    expect(stalls).toHaveLength(20);
    expect(stalls.reduce((n, [a, b]) => n + b - a, 0) / 60e3).toBeCloseTo(130);
  });
  it('counts a tool call as work until its limit, and one with no limit until its result', () => {
    const during = (c) => inMinutes(findStalls([quietly(mainThread(100, { calls: [c] }), [10, 90])]));
    expect(during(call('Bash', 10, 80))).toEqual([[20, 90]]);
    expect(during(call('Bash', 10, 80, { input: { timeout: 30 * 60e3 } }))).toEqual([[40, 90]]);
    expect(during(call('mcp__maps__render', 10, 80))).toEqual([]);
    expect(during(call('Edit', 10, 80))).toEqual([[10, 90]]);
    expect(during(call('Agent', 10, 80))).toEqual([[10, 90]]);
  });
  it('is none before the notice of a background command, and one before the notice of an agent that was silent too', () => {
    const notice = (id) => ({ prompts: [{ ts: min(0), text: 'go' }, { ts: min(90), text: `<task-notification>\n<task-id>x</task-id>\n<tool-use-id>${id}</tool-use-id>`, notice: true }] });
    const bash = call('Bash', 9, 0, { input: { run_in_background: true } });
    const spawn = call('Agent', 9, 0, { input: { run_in_background: true } });
    expect(findStalls([quietly(mainThread(100, { calls: [bash], ...notice(bash.id) }), [10, 90])])).toEqual([]);
    expect(inMinutes(findStalls([quietly(mainThread(100, { calls: [spawn], ...notice(spawn.id) }), [10, 90]), quietly(agent('text', 9, 90, [], 'main'), [10, 90])]))).toEqual([[10, 90]]);
  });
  it('is none for the time a long reply takes to write', () => {
    expect(findStalls([quietly(mainThread(100), [10, 24, { out: 40_000 }])])).toEqual([]);
    expect(inMinutes(findStalls([quietly(mainThread(100), [10, 90, { out: 1_800 }])]))).toEqual([[10, 89]]);
  });
});

describe('questionWaits', () => {
  const ask = (from, took, question, f = {}) => call('AskUserQuestion', from, took, { input: { questions: [{ question }, ...(f.more ?? [])] }, ...f });
  const waitOf = (c) => [c.startedAt, c.startedAt + c.durationMs];
  const show = (rows) => rows.map((q) => [q.question, q.waitMs / 60e3, q.answerMs === null ? null : q.answerMs / 60e3, q.chain.map((r) => `${r.agent.id} ${r.durationMs / 60e3}`).join(', '), q.ownMs / 60e3]);
  it("measures from the user's last word to the question, with the agents it waited on, and leaves out a stall", () => {
    const calls = [ask(4, 1, 'Which trail?'), ask(65, 20, 'Which cover?', { more: [{ question: 'Which paper?' }] })];
    const agents = [
      mainThread(300, { calls, userWaits: calls.map(waitOf) }),
      agent('draft', 6, 20, [], 'main'),
      agent('finish', 21, 64, [], 'main'),
      agent('facts', 6, 90, [], 'main'), // still at work when the question came: beside it
      agent('book', 86, 299, [], 'main'),
    ];
    const rows = questionWaits(agents, [[min(30), min(50)]]);
    expect(show(rows)).toEqual([['Which trail?', 4, 1, '', 4], ['Which cover?', 40, 20, 'draft 14, finish 23', 3]]);
    expect([rows[1].more, rows[1].stalledMs / 60e3]).toEqual([1, 20]);
  });
  it('counts a reply that ends on a question, not one that ends on none nor a message typed while agents work', () => {
    const prompts = [{ ts: min(0), text: 'go' }, { ts: min(12), text: 'faster?' }, { ts: min(40), text: 'the ridge', replyTo: 'Which map?' }, { ts: min(60), text: 'thanks, now the index' }];
    const agents = [mainThread(90, { prompts, userWaits: [[min(2), min(12)], [min(30), min(40)], [min(50), min(60)]], calls: [ask(70, null, 'Which paper?')] }), agent('text', 1, 29, [], 'main')];
    expect(show(questionWaits(agents, []))).toEqual([['Which map?', 30, 10, 'text 28', 2], ['Which paper?', 10, null, '', 10]]);
  });
  it('leaves out a question call that failed on its own, and keeps one the user turned down', () => {
    const bad = ask(5, 0, 'Which?', { isError: true, errorText: 'InputValidationError: options is missing' });
    const no = ask(8, 2, 'Which trail?', { isError: true, errorText: "The user doesn't want to proceed with this tool use." });
    expect(show(questionWaits([mainThread(20, { calls: [bad, no], userWaits: [waitOf(no)] })], []))).toEqual([['Which trail?', 8, 2, '', 8]]);
  });
});
