import { describe, expect, it } from 'vitest';

import { isUnder, jobByHand, pagesFetched, parseFixes, quantile, repeatedFetches, savingOf, sessionsAfter } from './savingsLib.mjs';

const call = (id, at, name, input, extra = {}) => ({ id, name, input, startedAt: at, durationMs: 1000, modelMs: 500, cost: 100, ...extra });

describe('quantile', () => {
  it('lies between neighbours, and is null for an empty list', () => {
    expect(quantile([40, 10, 20, 30], 0.5)).toBe(25);
    expect(quantile([10, 20, 30], 0.25)).toBe(15);
    expect(quantile([7], 0.75)).toBe(7);
    expect(quantile([], 0.5)).toBeNull();
  });
});

describe('jobByHand', () => {
  const calls = [
    call('c0', 5, 'Bash', { command: 'ls shot.mjs' }),
    call('c1', 10, 'Write', { file_path: '/tmp/shot.mjs', content: 'x' }),
    call('c2', 20, 'Bash', { command: 'node /tmp/shot.mjs a' }, { isError: true }),
    call('c3', 30, 'Edit', { file_path: '/tmp/shot.mjs', old_string: 'a', new_string: 'b' }),
    call('c4', 40, 'Bash', { command: 'node /tmp/shot.mjs a' }),
    call('c5', 50, 'Bash', { command: 'node /tmp/trail-shot.mjs; cat shot.mjs.txt' }),
  ];

  it('counts writing the script, correcting it and every run of it, the failed ones too', () => {
    expect(jobByHand([{ agent: 'main', name: 'shot.mjs', ts: 10 }], () => calls)).toEqual({ cost: 400, ms: 6000, runs: 2 });
  });

  it('counts a call once when two versions of the script share it', () => {
    const twice = [{ agent: 'main', name: 'shot.mjs', ts: 10 }, { agent: 'main', name: 'shot.mjs', ts: 10 }];
    expect(jobByHand(twice, () => calls).cost).toBe(400);
  });

  it('a heredoc that writes and runs the file is one run; an inline body is written and run in one call', () => {
    const one = [call('h', 10, 'Bash', { command: "cat > /tmp/s.py <<'EOF'\nx\nEOF\npython3 /tmp/s.py" })];
    expect(jobByHand([{ agent: 'main', name: 's.py', ts: 10 }], () => one)).toEqual({ cost: 100, ms: 1500, runs: 1 });
    expect(jobByHand([{ agent: 'a1', name: 'node heredoc', ts: 10 }], (a) => (a === 'a1' ? one : []))).toEqual({ cost: 100, ms: 1500, runs: 1 });
  });

  it('is null when no call wrote the script', () => {
    expect(jobByHand([{ agent: 'gone', name: 'shot.mjs', ts: 10 }], () => undefined)).toBeNull();
  });
});

describe('pages fetched again', () => {
  const feed = 'https://maps.example.org/feed/v3';
  it('reads a WebFetch and a curl, and no other call', () => {
    expect(pagesFetched(call('a', 1, 'WebFetch', { url: `${feed}/#top` }))).toEqual([feed]);
    expect(pagesFetched(call('a', 1, 'Bash', { command: `curl -s '${feed}?day=1&to=2' | head` }))).toEqual([`${feed}?day=1&to=2`]);
    expect(pagesFetched(call('a', 1, 'Bash', { command: `echo ${feed}` }))).toEqual([]);
  });

  it('an address holds the pages under it, not its lookalikes', () => {
    expect(isUnder(feed, 'https://maps.example.org/feed')).toBe(true);
    expect(isUnder(feed, 'https://maps.example.org/')).toBe(true);
    expect(isUnder('https://maps.example.org/feeds', 'https://maps.example.org/feed')).toBe(false);
  });

  it('costs the fetches after the first of a page several agents fetched, and nothing for a page one agent did', () => {
    const agent = (id, at, url) => ({ id, calls: [call(id, at, 'WebFetch', { url })] });
    const agents = [agent('a', 3, feed), agent('b', 1, feed), agent('c', 2, feed), agent('d', 4, 'https://maps.example.org/other')];
    expect(repeatedFetches(agents, 'https://maps.example.org')).toEqual({ cost: 200, ms: 3000, runs: 2 });
    expect(repeatedFetches([agents[0], agents[3]], 'https://maps.example.org')).toBeNull();
  });
});

describe('parseFixes', () => {
  it('keeps the last record of a tool or hook, and skips what is not one', () => {
    const line = (o) => `${JSON.stringify(o)}\n`;
    const text = line({ at: '2027-01-01', tool: 'scripts/a.mjs' }) + line({ at: '2027-01-02', hook: 'h.sh' }) + line({ at: '2027-01-03', tool: 'scripts/a.mjs' }) + '{"torn\n' + line({ tool: 'x' });
    expect(parseFixes(text).map((f) => f.at)).toEqual(['2027-01-02', '2027-01-03']);
  });
});

describe('savingOf', () => {
  const AT = '2027-01-10T00:00:00.000Z';
  const TOOL = 'scripts/trail-shot.mjs';
  // 4 of 20 sessions did the job by hand: 1000 for two runs, 2000 for two, 3000 for two, 4000 for two
  const jobs = [1000, 2000, 3000, 4000].map((cost, i) => ({ session: `old-${i}`, cost, ms: cost * 10, runs: 2 }));
  const fix = { at: AT, tool: TOOL, before: { kind: 'script', sessions: 20, jobs } };
  const session = (n, over = {}) => ({ session: `s-${n}`, startedAt: `2027-01-${11 + n}T08:00:00.000Z`, tools: [], byHand: [], refusals: [], ...over });
  const uses = (calls) => ({ tools: [{ tool: TOOL, calls, cost: calls * 100, ms: calls * 500 }] });

  it('caps the jobs replaced at the earlier rate, however many sessions use the tool and however often', () => {
    const after = Array.from({ length: 10 }, (_, i) => session(i, uses(i === 0 ? 5000 : 3)));
    const s = savingOf(fix, after);
    // 4 of 20 before: 2 of 10 after
    expect(s.used).toBe(10);
    expect(s.jobs).toEqual([2, 2]);
    // a job by hand less its 2 runs at 100 each: 800 to 3800, the quartiles 1550 and 3050
    expect(s.cost).toEqual([3100, 6100]);
    expect(s.ms).toEqual([2 * (17500 - 1000), 2 * (32500 - 1000)]);
  });

  it('counts no more jobs than sessions that used the tool, and takes off those that still did it by hand', () => {
    const after = Array.from({ length: 10 }, (_, i) => session(i, i === 0 ? uses(1) : i === 1 ? { byHand: [TOOL] } : {}));
    expect(savingOf(fix, after).jobs).toEqual([1, 1]);
    const still = after.map((e, i) => (i < 4 ? { ...e, byHand: [TOOL] } : e));
    expect(savingOf(fix, still).jobs).toEqual([0, 1]);
    expect(savingOf(fix, still).cost[0]).toBe(0);
  });

  it('a tool nobody used has saved nothing', () => {
    expect(savingOf(fix, [session(1), session(2)])).toMatchObject({ sessions: 2, used: 0, jobs: [0, 0], cost: [0, 0], ms: [0, 0] });
    expect(savingOf(fix, [])).toMatchObject({ sessions: 0, cost: [0, 0] });
  });

  it('a tool dearer than the work by hand shows a loss, the larger end first', () => {
    const after = Array.from({ length: 10 }, (_, i) => session(i, { tools: [{ tool: TOOL, calls: 1, cost: 5000, ms: 0 }] }));
    expect(savingOf(fix, after).cost).toEqual([2 * (1750 - 10000), 2 * (3250 - 10000)]);
  });

  it('for a shared fetch, the low end leaves every agent a run of the tool, the high end none', () => {
    const fetched = { at: AT, tool: TOOL, before: { kind: 'fetch', sessions: 1, jobs: [{ session: 'old', cost: 1000, ms: 1000, runs: 3 }] } };
    expect(savingOf(fetched, [session(1, uses(1))]).cost).toEqual([700, 1000]);
  });

  it('counts only sessions that started after the fix and have their tools on record', () => {
    const before = session(0, { startedAt: '2027-01-09T23:00:00.000Z' });
    const { tools: _tools, ...old } = session(1);
    expect(sessionsAfter([before, old, session(2)], AT).map((e) => e.session)).toEqual(['s-2']);
  });

  it('for a hook, counts its refusals and the sessions they were in', () => {
    const hook = { at: AT, hook: '.claude/hooks/deploy-guard.sh' };
    const refused = (calls) => ({ refusals: [{ hook: hook.hook, calls }] });
    expect(savingOf(hook, [session(1, refused(2)), session(2), session(3, refused(1)), session(4, { refusals: [{ hook: 'other.sh', calls: 9 }] })])).toEqual({ hook: hook.hook, at: AT, sessions: 4, sessionsRefused: 2, refusals: 3 });
  });
});
