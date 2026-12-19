import { describe, expect, test } from 'vitest';

import { clearedBefore, clearLine, CLEARS_MAX_AGE_MS, CLOSE_MS, keptClears, LINK_MS, parseClears, previousSession, retroFirst, transcriptSpan } from './previousLib.mjs';

const T = Date.parse('2026-11-20T10:00:00.000Z');
const session = (id, firstAt, lastAt, firstPrompt = null) => ({ id, firstAt, lastAt, firstPrompt });

describe('the clears the watcher keeps', () => {
  test('a line reads back as it was written, and a line cut short or of another shape is left out', () => {
    const text = `${clearLine('end', 'old', T)}${clearLine('start', 'new', T + 300)}{"event":"end","sess\n{"event":"other","session":"x","at":1}\n`;
    expect(parseClears(text)).toEqual([
      { event: 'end', session: 'old', at: T },
      { event: 'start', session: 'new', at: T + 300 },
    ]);
    expect(parseClears('')).toEqual([]);
  });

  test('clears older than 14 days are dropped', () => {
    const clears = [{ event: 'end', session: 'a', at: T - CLEARS_MAX_AGE_MS - 1 }, { event: 'end', session: 'b', at: T - 1000 }];
    expect(keptClears(clears, T).map((c) => c.session)).toEqual(['b']);
  });

  test('the /clear that started a session links it to the session it ended, in either order, the nearest end within a minute', () => {
    const clears = [
      { event: 'end', session: 'long-ago', at: T - LINK_MS - 1 },
      { event: 'start', session: 'fresh', at: T },
      { event: 'end', session: 'the-long-one', at: T + 40 },
      { event: 'end', session: 'a-side-session', at: T - 20_000 },
    ];
    expect(clearedBefore(clears, 'fresh')).toEqual({ session: 'the-long-one', at: T + 40 });
    expect(clearedBefore(clears, 'opened-afresh')).toBeNull();
    expect(clearedBefore([{ event: 'start', session: 'fresh', at: T }, { event: 'end', session: 'long-ago', at: T - LINK_MS - 1 }], 'fresh')).toBeNull();
  });
});

describe('the session before this one', () => {
  const sessions = [
    session('fresh', T + 60_000, T + 61_000),
    session('the-long-one', T - 5 * 3600_000, T),
    session('a-side-session', T - 3600_000, T - 10 * 60_000),
    session('last-week', T - 7 * 864e5, T - 7 * 864e5 + 3600_000),
  ];

  test('a /clear link wins, and names no other session', () => {
    const clears = [{ event: 'start', session: 'fresh', at: T + 1000 }, { event: 'end', session: 'a-side-session', at: T + 1200 }];
    expect(previousSession({ current: 'fresh', clears, sessions })).toEqual({ session: 'a-side-session', how: 'clear', at: T + 1200, close: [] });
  });

  test('without a link it is the newest other session that ended before this one began, with those that ended within 15 minutes before it', () => {
    expect(previousSession({ current: 'fresh', clears: [], sessions })).toEqual({ session: 'the-long-one', how: 'newest', at: T, close: ['a-side-session'] });
    const apart = sessions.map((s) => (s.id === 'a-side-session' ? { ...s, lastAt: T - CLOSE_MS - 1 } : s));
    expect(previousSession({ current: 'fresh', clears: [], sessions: apart }).close).toEqual([]);
  });

  test('a linked session with no transcript falls back to the newest; a session still going on after this one began is not before it', () => {
    const clears = [{ event: 'start', session: 'fresh', at: T + 1000 }, { event: 'end', session: 'deleted', at: T + 1200 }];
    expect(previousSession({ current: 'fresh', clears, sessions }).session).toBe('the-long-one');
    const going = [...sessions, session('still-going', T - 60_000, T + 3600_000)];
    expect(previousSession({ current: 'fresh', clears: [], sessions: going }).session).toBe('the-long-one');
  });

  test('a session with no transcript yet began now; with no other session there is none before it', () => {
    expect(previousSession({ current: 'not-written-yet', clears: [], sessions, now: T + 3600_000 }).session).toBe('fresh');
    expect(previousSession({ current: 'fresh', clears: [], sessions: [sessions[0]] })).toBeNull();
  });
});

describe('transcriptSpan', () => {
  const line = (o) => JSON.stringify(o);
  test('the first and last times and the first typed prompt, from the first and last kilobytes, a cut line skipped', () => {
    const head = [
      line({ type: 'summary', summary: 'x' }),
      line({ type: 'user', isMeta: true, message: { role: 'user', content: 'Caveat: local commands' }, timestamp: '2026-11-20T09:00:00.000Z' }),
      line({ type: 'user', message: { role: 'user', content: '<command-name>/check-feed</command-name>\n<command-args>v3</command-args>' }, timestamp: '2026-11-20T09:00:01.000Z' }),
      '{"type":"assistant","cut',
    ].join('\n');
    const tail = ['ant","message":{}}', line({ type: 'assistant', timestamp: '2026-11-20T11:30:00.000Z' }), ''].join('\n');
    expect(transcriptSpan(head, tail)).toEqual({
      firstAt: Date.parse('2026-11-20T09:00:00.000Z'),
      lastAt: Date.parse('2026-11-20T11:30:00.000Z'),
      firstPrompt: '<command-name>/check-feed</command-name>\n<command-args>v3</command-args>',
    });
    expect(transcriptSpan('', '')).toEqual({ firstAt: null, lastAt: null, firstPrompt: null });
  });
});

describe('retroFirst', () => {
  const user = (content, extra = {}) => JSON.stringify({ type: 'user', message: { role: 'user', content }, ...extra });
  const calls = (...blocks) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'On it.' }, ...blocks.map(([name, input], i) => ({ type: 'tool_use', id: `t${i}`, name, input }))] } });
  test('the retro typed or started before any other tool call: the session did nothing before it', () => {
    expect(retroFirst([user('<command-message>session-retro:retro</command-message>\n<command-name>/session-retro:retro</command-name>'), calls(['Bash', { command: 'session-retro config show --json' }])].join('\n'))).toBe(true);
    expect(retroFirst([user('Run the retro.'), calls(['Skill', { skill: 'session-retro:retro' }])].join('\n'))).toBe(true);
    expect(retroFirst([user('hi'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello.' }] } }), user('where did the tokens go?'), calls(['Bash', { command: '  session-retro profile' }])].join('\n'))).toBe(true);
  });

  test('another tool call first, a retro the head does not show, or another skill: it did something else', () => {
    expect(retroFirst([user('fix the export'), calls(['Read', { file_path: 'src/export.ts' }]), calls(['Skill', { skill: 'session-retro:retro' }])].join('\n'))).toBe(false);
    expect(retroFirst([user('fix the export'), calls(['Skill', { skill: 'session-retro:retro' }], ['Read', { file_path: 'a' }])].join('\n'))).toBe(false);
    expect(retroFirst([user('check the feed'), calls(['Skill', { skill: 'check-feed' }])].join('\n'))).toBe(false);
    expect(retroFirst(user('a long session whose start is all the head holds'))).toBe(false);
    expect(retroFirst('')).toBe(false);
  });
});
