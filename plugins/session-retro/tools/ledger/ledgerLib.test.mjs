import { describe, expect, it } from 'vitest';

import { backfillCandidates, byCommand, carriedShare, entryFor, isDay, ledgerLine, ledgerPath, median, migratedLedger, parseLedger, reportable, since, splitAt, trend, withEntry } from './ledgerLib.mjs';

const T0 = Date.parse('2025-03-04T10:00:00Z');
const min = 60e3;
const usage = (n) => ({ input: n, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 10 * n, output: n });

const cmd = (name) => `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>`;

function profile(overrides = {}) {
  const main = {
    id: 'main',
    depth: 0,
    label: 'main thread',
    cost: 1000,
    turns: 10,
    usage: usage(100),
    models: ['model-large'],
    firstTs: T0,
    lastTs: T0 + 30 * min,
    promptWaitMs: 5 * min,
    prompts: [{ ts: T0, text: cmd('check-feed') }],
    commands: [{ ts: T0, name: '/check-feed' }],
    instructionFiles: [{ path: '/hike/notes/CLAUDE.md', kind: 'Project', chars: 900 }, { path: '/home/u/.claude/CLAUDE.md', kind: 'User', chars: 100 }],
    calls: [
      { name: 'AskUserQuestion', input: {}, durationMs: 3 * min },
      { name: 'Skill', input: { skill: 'commit' }, durationMs: 1000 },
    ],
    ...overrides.main,
  };
  const sub = { id: 'a1', depth: 1, label: 'read the feed', cost: 500, turns: 5, usage: usage(50), models: ['model-small'], firstTs: T0 + min, lastTs: T0 + 10 * min, calls: [], prompts: [], commands: [], instructionFiles: [] };
  return { session: 's-1', agents: [main, ...(overrides.subs ?? [sub])], scripts: null };
}

describe('entryFor', () => {
  it('records cost, time, waiting on the user, the opening command and what was loaded', () => {
    const e = entryFor(profile(), { endedAt: T0 + 31 * min, noted: false, roots: ['/hike/notes'], home: '/home/u' });
    expect(e).toMatchObject({
      v: 1,
      session: 's-1',
      startedAt: '2025-03-04T10:00:00.000Z',
      endedAt: '2025-03-04T10:31:00.000Z',
      wallMs: 30 * min,
      userWaitMs: 8 * min,
      activeMs: 22 * min,
      cost: 1500,
      carried: 0,
      turns: 15,
      subagents: 1,
      models: ['model-large', 'model-small'],
      command: '/check-feed',
      commands: ['/check-feed'],
      skills: ['commit'],
      instructions: [{ path: 'CLAUDE.md', kind: 'Project', chars: 900 }, { path: '~/.claude/CLAUDE.md', kind: 'User', chars: 100 }],
      instructionChars: 1000,
      signals: [],
      noted: false,
      ranRetro: false,
    });
    expect(e.usage).toEqual({ input: 150, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 1500, output: 150 });
  });

  it('names the instruction files only a subagent loaded, outside the session\'s own size', () => {
    const p = profile();
    p.agents.find((a) => a.depth === 1).instructionFiles = [{ path: '/hike/notes/app/CLAUDE.md', kind: 'Project', chars: 400 }, { path: '/hike/notes/CLAUDE.md', kind: 'Project', chars: 900 }];
    const e = entryFor(p, { roots: ['/hike/notes'], home: '/home/u' });
    expect(e.instructions.filter((f) => f.sub)).toEqual([{ path: 'app/CLAUDE.md', kind: 'Project', chars: 400, sub: true }]);
    expect(e.instructionChars).toBe(1000);
  });
  it('never counts more waiting than the session lasted', () => {
    const e = entryFor(profile({ main: { promptWaitMs: 90 * min } }));
    expect(e.userWaitMs).toBe(30 * min);
    expect(e.activeMs).toBe(0);
  });

  it('marks a line a backfill added, and only such a line', () => {
    expect(entryFor(profile(), { backfill: true }).backfill).toBe(true);
    expect('backfill' in entryFor(profile())).toBe(false);
  });

  it('marks a session that ran the retro', () => {
    const e = entryFor(profile({ main: { calls: [{ name: 'Bash', input: { command: 'session-retro profile' } }] } }));
    expect(e.ranRetro).toBe(true);
  });

  it('records the committed tools the session ran, the ones it did by hand and the hooks that refused a call, its own only', () => {
    const run = (ran, extra = {}) => ({ name: 'Bash', input: {}, ran, cost: 90, durationMs: 2000, modelMs: 1000, ...extra });
    const refused = { name: 'Bash', input: {}, isError: true, errorText: 'PreToolUse:Bash hook error: [bash .claude/hooks/deploy-guard.sh]: BLOCKED' };
    const sub = { id: 'a1', depth: 1, label: 'x', cost: 1, turns: 1, usage: usage(1), firstTs: T0, lastTs: T0, calls: [run(['scripts/a.mjs']), refused] };
    const p = profile({ main: { calls: [run(['scripts/a.mjs', 'scripts/b.mjs']), refused, { name: 'Bash', input: {}, isError: true, errorText: 'Exit code 1' }] }, subs: [sub, { ...sub, id: 'main@s-0', session: 's-0' }] });
    const group = (session, path) => ({ scripts: [{ session, name: 'x.mjs' }], earlierSessions: [], names: ['x.mjs'], committed: [{ path, score: 0.8 }] });
    p.scripts = { groups: [group('s-1', 'scripts/c.mjs'), group('s-0', 'scripts/d.mjs')] };
    const e = entryFor(p);
    expect(e.tools).toEqual([{ tool: 'scripts/a.mjs', calls: 2, ms: 4500, cost: 135 }, { tool: 'scripts/b.mjs', calls: 1, ms: 1500, cost: 45 }]);
    expect(e.byHand).toEqual(['scripts/c.mjs']);
    expect(e.refusals).toEqual([{ hook: '.claude/hooks/deploy-guard.sh', calls: 2 }]);
  });

  it('keeps the watcher\'s signals', () => {
    const fetch = (id) => ({ id, depth: 1, label: id, cost: 1, turns: 1, usage: usage(1), firstTs: T0, lastTs: T0, calls: [{ name: 'WebFetch', input: { url: 'https://trails.example/feed' } }] });
    const e = entryFor(profile({ subs: [fetch('a1'), fetch('a2')] }), { noted: true });
    expect(e.signals[0].kind).toBe('repeated-fetch');
    expect(e.noted).toBe(true);
  });
});

describe('entryFor: the run of the opening command', () => {
  const REFUSED = "The user doesn't want to proceed with this tool use. The tool use was rejected.";
  const STOP = '[Request interrupted by user for tool use]';
  const commit = (startedAt, isError = false) => ({ name: 'Bash', input: { command: 'git commit -m x' }, startedAt, durationMs: 1000, isError });

  it('records where the user interrupted the run and the commits made in it, not those after the next command', () => {
    const e = entryFor(
      profile({
        main: {
          prompts: [{ ts: T0, text: cmd('check-feed') }, { ts: T0 + 22 * min, text: STOP }, { ts: T0 + 23 * min, text: cmd('commit') }],
          commands: [{ ts: T0, name: '/check-feed' }, { ts: T0 + 23 * min, name: '/commit' }],
          calls: [
            commit(T0 + 3 * min),
            { name: 'AskUserQuestion', input: { questions: [{ question: 'Apply the importer changes?' }] }, startedAt: T0 + 7 * min, durationMs: 15 * min, isError: true, errorText: REFUSED },
            commit(T0 + 24 * min),
          ],
        },
      }),
      { endedAt: T0 + 31 * min },
    );
    expect(e.stop).toEqual({ afterMs: 7 * min, tool: 'AskUserQuestion', question: 'Apply the importer changes?' });
    expect(e.commits).toBe(1);
  });

  it('has a null stop for a run nobody interrupted, and no stop, with every commit, for a session no command opened', () => {
    expect(entryFor(profile(), { endedAt: T0 + 31 * min }).stop).toBeNull();
    const plain = entryFor(profile({ main: { prompts: [{ ts: T0, text: 'fix the map' }], commands: [], calls: [commit(T0 + min), commit(T0 + 2 * min, true), commit(T0 + 9 * min)] } }), { endedAt: T0 + 31 * min });
    expect(plain).not.toHaveProperty('stop');
    expect(plain.commits).toBe(2);
  });
});

describe('ledgerPath', () => {
  it('is relative to the deepest project root that holds it, else under ~, else as given', () => {
    const roots = ['/hike/notes', '/hike/notes/.claude/worktrees/map'];
    expect(ledgerPath('/hike/notes/.claude/worktrees/map/CLAUDE.md', roots, '/home/u')).toBe('CLAUDE.md');
    expect(ledgerPath('/hike/notes/app/CLAUDE.md', roots, '/home/u')).toBe('app/CLAUDE.md');
    expect(ledgerPath('/home/u/.claude/CLAUDE.md', roots, '/home/u')).toBe('~/.claude/CLAUDE.md');
    expect(ledgerPath('/etc/claude/CLAUDE.md', roots, '/home/u')).toBe('/etc/claude/CLAUDE.md');
  });
});

describe('parseLedger', () => {
  it('reads one entry per session, its last line, oldest first, skipping torn lines', () => {
    const a = { session: 'a', endedAt: '2025-03-05T00:00:00.000Z', cost: 1 };
    const b1 = { session: 'b', endedAt: '2025-03-04T00:00:00.000Z', cost: 2 };
    const b2 = { session: 'b', endedAt: '2025-03-06T00:00:00.000Z', cost: 3 };
    const text = ledgerLine(a) + ledgerLine(b1) + '{"session":"c","endedAt"\n' + ledgerLine(b2);
    expect(parseLedger(text)).toEqual([a, b2]);
  });
});

describe('withEntry', () => {
  const a = { session: 'a', endedAt: '2025-03-04T00:00:00.000Z', cost: 1 };
  const b1 = { session: 'b', endedAt: '2025-03-05T00:00:00.000Z', cost: 2 };
  const b2 = { session: 'b', endedAt: '2025-03-06T00:00:00.000Z', cost: 3 };

  it('adds a session not yet in the ledger as its last line', () => {
    expect(withEntry('', a)).toBe(ledgerLine(a));
    expect(withEntry(ledgerLine(a), b1)).toBe(ledgerLine(a) + ledgerLine(b1));
  });

  it('replaces the line of a session that ended again (resumed), so it is counted once', () => {
    expect(withEntry(ledgerLine(b1) + ledgerLine(a), b2)).toBe(ledgerLine(a) + ledgerLine(b2));
  });

  it('keeps the last line of a session a ledger written before already holds twice, and drops torn lines', () => {
    const c = { session: 'c', endedAt: '2025-03-07T00:00:00.000Z' };
    expect(withEntry(ledgerLine(b1) + ledgerLine(a) + '{"torn\n' + ledgerLine(b2), c)).toBe(ledgerLine(a) + ledgerLine(b2) + ledgerLine(c));
  });

  it('with replace off (a backfill), leaves a session already in the ledger as it is', () => {
    expect(withEntry(ledgerLine(b1), b2, { replace: false })).toBeNull();
    expect(withEntry(ledgerLine(a), b2, { replace: false })).toBe(ledgerLine(a) + ledgerLine(b2));
  });
});

describe('migratedLedger', () => {
  it('keeps the lines of the sessions it is told to keep, as written', () => {
    const mine = ledgerLine({ v: 1, session: 'mine', endedAt: '2025-03-04T10:00:00.000Z', cost: 5, noted: true });
    const later = ledgerLine({ v: 1, session: 'mine-later', endedAt: '2025-03-04T12:00:00.000Z', cost: 9 });
    const theirs = ledgerLine({ v: 1, session: 'theirs', endedAt: '2025-03-04T11:00:00.000Z', cost: 7 });
    const text = mine + theirs + '{"torn\n' + later;
    expect(migratedLedger(text, (id) => id.startsWith('mine'))).toBe(mine + later);
  });

  it('keeps nothing from an empty ledger or one with no session to keep', () => {
    expect(migratedLedger('', () => true)).toBe('');
    expect(migratedLedger(ledgerLine({ v: 1, session: 'x', endedAt: '2025-03-04T10:00:00.000Z' }), () => false)).toBe('');
  });
});

describe('median', () => {
  it('is the middle value, or the mean of the two middle ones, and null for none', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });
});

const run = (command, day, cost, activeMs = 10 * min) => ({ session: `${command}-${day}`, command, endedAt: `2025-03-${String(day).padStart(2, '0')}T12:00:00.000Z`, cost, activeMs, userWaitMs: min, signals: [] });

describe('trend', () => {
  it('compares the latest third of sessions with the earliest, from 6 sessions on', () => {
    const runs = [100, 110, 90, 100, 60, 50].map((c, i) => run('/check-feed', i + 1, c, c * min));
    const t = trend(runs);
    expect(t.sessionsCompared).toBe(2);
    expect(t.cost).toBeCloseTo(55 / 105 - 1);
    expect(t.active).toBeCloseTo(55 / 105 - 1);
    expect(trend(runs.slice(0, 5))).toBeNull();
  });
});

describe('byCommand', () => {
  const entries = [
    run('/check-feed', 1, 100),
    run(null, 2, 900),
    run('/trail-summary', 3, 50),
    run('/check-feed', 4, 300),
    run('/trail-summary', 5, 70),
    run('/trail-summary', 6, 60),
  ];
  it('groups by the opening command, most costly in total first, plain-message sessions last', () => {
    const w = byCommand(entries);
    expect(w.map((x) => x.command)).toEqual(['/check-feed', '/trail-summary', null]);
    expect(w[0]).toMatchObject({ sessions: 2, totalCost: 400, medianCost: 200, first: entries[0].endedAt, last: entries[3].endedAt, trend: null });
    expect(w[1]).toMatchObject({ sessions: 3, medianCost: 60, medianActiveMs: 10 * min, medianWaitMs: min });
  });
  it('gives the share of the cost that was carried, over the lines that record it', () => {
    expect(byCommand(entries)[0].carriedShare).toBeNull();
    const kept = [run('/check-feed', 1, 100), { ...run('/check-feed', 2, 300), carried: 120 }, { ...run('/check-feed', 3, 100), carried: 40 }];
    expect(carriedShare(kept)).toBe(0.4);
    expect(byCommand(kept)[0].carriedShare).toBe(0.4);
  });
  it('leaves out commands with fewer sessions than asked', () => {
    expect(byCommand(entries, { minSessions: 3 }).map((x) => x.command)).toEqual(['/trail-summary']);
  });
  it('gives no change for the sessions opened by a plain message, however many', () => {
    const plain = [1, 2, 3, 4, 5, 6, 7].map((d) => run(null, d, d * 100));
    expect(byCommand(plain)[0]).toMatchObject({ command: null, sessions: 7, trend: null });
  });
});

describe('backfillCandidates', () => {
  it('takes the recent sessions not in the ledger, oldest first, never the one running', () => {
    const now = Date.parse('2025-03-31T12:00:00Z');
    const at = (d) => Date.parse(`2025-03-${String(d).padStart(2, '0')}T12:00:00Z`);
    const sessions = [
      { id: 'new', mtimeMs: at(30) },
      { id: 'old', mtimeMs: at(1) },
      { id: 'known', mtimeMs: at(20) },
      { id: 'mid', mtimeMs: at(10) },
      { id: 'running', mtimeMs: at(31) },
    ];
    expect(backfillCandidates(sessions, { inLedger: new Set(['known']), current: 'running', days: 25, now })).toEqual(['mid', 'new']);
  });
});

describe('splitAt', () => {
  const sessions = [
    run('/check-feed', 1, 100, 10 * min),
    run('/check-feed', 2, 120, 12 * min),
    run('/check-feed', 3, 80, 8 * min),
    run('/check-feed', 10, 50, 5 * min),
    run('/check-feed', 11, 70, 7 * min),
  ];
  it('compares the sessions that ended before the day with those on it or after', () => {
    const s = splitAt(sessions, '2025-03-10');
    expect(s.before).toEqual({ sessions: 3, medianCost: 100, medianActiveMs: 10 * min });
    expect(s.after).toEqual({ sessions: 2, medianCost: 60, medianActiveMs: 6 * min });
    expect(s.change.cost).toBeCloseTo(-0.4);
    expect(s.change.active).toBeCloseTo(-0.4);
  });
  it('gives no change when a side has fewer than 2 sessions', () => {
    expect(splitAt(sessions, '2025-03-11').change).toBeNull();
    expect(splitAt(sessions, '2025-04-01')).toMatchObject({ after: { sessions: 0, medianCost: null }, change: null });
  });
});

describe('isDay', () => {
  it('takes a real date as YYYY-MM-DD, and nothing else', () => {
    expect(isDay('2025-03-10')).toBe(true);
    expect(isDay('2025-02-30')).toBe(false);
    expect(isDay('2025-3-10')).toBe(false);
    expect(isDay(undefined)).toBe(false);
  });
});

describe('reportable', () => {
  it('leaves out sessions the model never replied in, and an older ledger\'s lines without turns', () => {
    const done = { session: 'a', endedAt: '2025-03-01T00:00:00.000Z', turns: 4 };
    const interrupted = { session: 'b', endedAt: '2025-03-02T00:00:00.000Z', turns: 0, command: '/check-feed' };
    const unprofiled = { v: 1, session: 'c', endedAt: '2025-03-03T00:00:00.000Z', quiet: true };
    expect(reportable([done, interrupted, unprofiled])).toEqual([done]);
  });
});

describe('since', () => {
  it('keeps the entries that ended within the last n days', () => {
    const now = Date.parse('2025-03-06T12:00:00Z');
    expect(since([run('/a', 1, 1), run('/a', 5, 1)], 2, now).map((e) => e.session)).toEqual(['/a-5']);
  });
});
