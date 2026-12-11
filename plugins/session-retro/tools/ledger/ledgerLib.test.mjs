import { describe, expect, it } from 'vitest';

import { entryFor, ledgerLine, ledgerPath, openingCommand, parseLedger } from './ledgerLib.mjs';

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

  it('never counts more waiting than the session lasted', () => {
    const e = entryFor(profile({ main: { promptWaitMs: 90 * min } }));
    expect(e.userWaitMs).toBe(30 * min);
    expect(e.activeMs).toBe(0);
  });

  it('marks a session that ran the retro', () => {
    const e = entryFor(profile({ main: { calls: [{ name: 'Bash', input: { command: 'session-retro profile' } }] } }));
    expect(e.ranRetro).toBe(true);
  });

  it('keeps the watcher\'s signals', () => {
    const fetch = (id) => ({ id, depth: 1, label: id, cost: 1, turns: 1, usage: usage(1), firstTs: T0, lastTs: T0, calls: [{ name: 'WebFetch', input: { url: 'https://trails.example/feed' } }] });
    const e = entryFor(profile({ subs: [fetch('a1'), fetch('a2')] }), { noted: true });
    expect(e.signals[0].kind).toBe('repeated-fetch');
    expect(e.noted).toBe(true);
  });
});

describe('openingCommand', () => {
  it('is the command the first typed prompt ran', () => {
    expect(openingCommand(profile().agents[0])).toBe('/check-feed');
  });
  it('skips a built-in command that came first', () => {
    const main = { prompts: [{ ts: 1, text: '<command-name>/model</command-name>' }, { ts: 2, text: cmd('check-feed') }], commands: [{ ts: 2, name: '/check-feed' }] };
    expect(openingCommand(main)).toBe('/check-feed');
  });
  it('is null when the session opened with a plain message', () => {
    const main = { prompts: [{ ts: 1, text: 'fix the map' }, { ts: 2, text: cmd('commit') }], commands: [{ ts: 2, name: '/commit' }] };
    expect(openingCommand(main)).toBeNull();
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
