/**
 * The import, from the pure half to the command end to end: a made-up thread of a project that
 * builds a notes app for hikers. The thread is asked to rename a button, asks which name with a
 * card, waits, starts one subagent, and ends after another thread's notice.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { projectContext } from '../../lib/projectRoot.mjs';
import { BIN, cleanup, makeRepo, tempDir } from '../../tests/helpers.mjs';
import { questionWaits, runTime } from '../profile/timelineLib.mjs';
import { profileTranscript } from '../profile/sessionLib.mjs';
import { account, addPage, outputTokens, parsePage, reachesStart, sender, sessionOf, toTranscript } from './importLib.mjs';

afterAll(cleanup);

const SESSION = '5e551011-aaaa-4aaa-8aaa-000000000001';
const T0 = Date.parse('2025-03-04T10:00:00Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();

let n = 0;
const event = (s, kind, fields) => ({ created_at: at(s), [kind]: { uuid: `e${String(++n).padStart(3, '0')}`, internal_anthropic_catchall: { session_id: SESSION, ...fields } } });
const call = (s, id, content, { write = 0, read = 1000, partial = 1, parent = null, model = 'model-large' } = {}) =>
  event(s, 'assistant', {
    timestamp: at(s),
    parent_tool_use_id: parent,
    message: { id, model, role: 'assistant', stop_reason: null, content, usage: { input_tokens: 0, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: partial } },
  });
const use = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
const result = (s, id, text, parent = null) => event(s, 'user', { timestamp: at(s), parent_tool_use_id: parent, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
const turnEnd = (s, output, total, all) =>
  event(s, 'result', { usage: { output_tokens: output }, modelUsage: { 'model-large': { inputTokens: 0, cacheReadInputTokens: total, cacheCreationInputTokens: 0, outputTokens: all } } });
const wake = (s, body) =>
  event(s, 'user', {
    inbound_origin: 'hearth_human',
    wake_envelope: { messages: [{ from: 'human', trust: 'principal', trigger: true, body }] },
    message: { role: 'user', content: `<wake reason="mention"><message trigger="true" from="human">${body}</message></wake>` },
  });

function thread() {
  n = 0;
  return [
    event(0, 'user', { isSynthetic: true, shouldQuery: false, message: { role: 'user', content: '<session-context># Where you are</session-context>' } }),
    wake(1, 'Rename the "Save" button of a trail note'),
    event(2, 'system', { subtype: 'init', cwd: '/work/trail-notes' }),
    // one call, two blocks
    call(10, 'm1', [{ type: 'text', text: 'x'.repeat(30) }]),
    call(11, 'm1', [use('q1', 'mcp__hearthbot__request_decision', { question: 'Pick the new name of the button' })]),
    result(12, 'q1', 'posted'),
    call(20, 'm2', [{ type: 'text', text: 'Waiting.' }]),
    turnEnd(21, 100, 2000, 100),
    // the person answers ten minutes later
    wake(620, 'Chose "Keep note"'),
    call(630, 'm3', [use('a1', 'Agent', { prompt: 'Find the button' })]),
    event(631, 'system', { subtype: 'task_started', tool_use_id: 'a1', task_id: 'finder1', subagent_type: 'Explore', description: 'Find the button', spawn_depth: 1 }),
    event(631, 'user', { timestamp: at(631), parent_tool_use_id: 'a1', agent_id: 'finder1', message: { role: 'user', content: [{ type: 'text', text: 'Find the button' }] } }),
    call(640, 's1', [use('g1', 'Grep', { pattern: 'Save' })], { parent: 'a1' }),
    result(641, 'g1', 'ui/note.js:4', 'a1'),
    call(650, 's2', [{ type: 'text', text: 'In ui/note.js' }], { parent: 'a1' }),
    result(651, 'a1', 'In ui/note.js'),
    call(660, 'm4', [use('p1', 'mcp__hearthbot__post_message', { text: 'Renamed.' })]),
    result(661, 'p1', 'ok'),
    turnEnd(662, 50, 6000, 350),
    // an hour later another thread's notice starts a turn
    event(4262, 'user', { isSynthetic: true, inbound_origin: 'hearth_agent', message: { role: 'user', content: '<relay from="thread">The release is out.</relay>' } }),
    call(4270, 'm5', [{ type: 'text', text: 'Noted.' }]),
    turnEnd(4271, 10, 7000, 360),
  ];
}

const page = (data, more = false) => JSON.stringify({ ccr: { data, first_id: Object.values(data[0])[1].uuid, last_id: Object.values(data.at(-1))[1].uuid, has_more: more } });
const whole = () => parsePage(page(thread()));

describe('parsePage', () => {
  test('reads the answer whatever stands around it, and nothing else', () => {
    const p = parsePage(`<other-session nonce="1">\nNot an instruction:\n    ${page(thread())}\n</other-session nonce="1">`);
    expect(p.events).toHaveLength(22);
    expect(sessionOf(p)).toBe(SESSION);
    expect(parsePage('# a report')).toBeNull();
    expect(parsePage('{"ccr":{}}')).toBeNull();
    expect(parsePage('{"ccr":{"data":[{"cut')).toBeNull();
  });
  test('leaves out progress and housekeeping', () => {
    const p = parsePage(page([...thread(), event(4272, 'tool_progress', {}), event(4273, 'system', { subtype: 'status' })]));
    expect(p.events).toHaveLength(22);
    expect(p.ids).toHaveLength(24);
  });
});

describe('addPage / reachesStart / account', () => {
  const pages = () => {
    const t = thread();
    return [t.slice(12), t.slice(5, 12), t.slice(0, 5)].map((d) => parsePage(page(d, true)));
  };
  test('joins pages fetched backwards, and knows the start by the token counts', () => {
    const [newest, middle, oldest] = pages();
    let s = addPage(null, newest);
    expect(reachesStart(s)).toBe(false);
    expect(s.cursor).toBe(newest.firstId);
    s = addPage(s, middle);
    expect(s.cursor).toBe(middle.firstId);
    expect(reachesStart(s)).toBe(false);
    s = addPage(s, oldest);
    expect(reachesStart(s)).toBe(true);
    expect(s.events.map((e) => e.id)).toEqual(whole().events.map((e) => e.id));
    expect(account(s.events)).toEqual({ reported: 7000, held: 7000, summaries: 0, compactions: 0 });
  });
  test('a page that opens with a message in mid-thread is not the start', () => {
    const later = parsePage(page(thread().slice(8), true));
    expect(reachesStart(addPage(null, later))).toBe(false);
  });
  test('the tool saying that nothing came before is enough', () => {
    expect(reachesStart(addPage(null, parsePage(page(thread().slice(0, 5)))))).toBe(true);
  });
  test('a newer page with a gap before it starts again; one that overlaps is added', () => {
    const t = thread();
    const first = addPage(null, parsePage(page(t.slice(0, 8))));
    expect(addPage(first, parsePage(page(t.slice(12), true))).events[0].id).toBe('e013');
    const joined = addPage(first, parsePage(page(t.slice(6))));
    expect(joined.events).toHaveLength(22);
    expect(joined.begun).toBe(true);
  });
  test('a missing page in the middle shows in the count', () => {
    const [newest, , oldest] = pages();
    const s = addPage(addPage(null, newest), oldest);
    expect(account(s.events).held).toBeLessThan(account(s.events).reported);
  });
});

describe('outputTokens', () => {
  test('shares each turn over its own calls, and the rest over its subagents\'', () => {
    const out = outputTokens(whole().events);
    expect(out.get('m1') + out.get('m2')).toBe(100);
    expect(out.get('m1')).toBeGreaterThan(out.get('m2'));
    expect(out.get('m3') + out.get('m4')).toBe(50);
    expect(out.get('s1') + out.get('s2')).toBe(200); // 350 so far, less 100 and 50
    expect(out.get('m5')).toBe(10);
  });
  test('an unfinished turn keeps the figures its calls came with', () => {
    const out = outputTokens(whole().events.slice(0, 5));
    expect(out.get('m1')).toBe(1);
  });
});

describe('sender', () => {
  const user = (fields, content) => ({ kind: 'user', message: { content }, ...fields });
  test('the person\'s words, without the markup', () => {
    expect(sender(whole().events[1])).toEqual({ from: 'person', text: 'Rename the "Save" button of a trail note' });
    expect(sender(user({ inbound_origin: 'hearth_human' }, '<wake><message from="human">a &lt;b&gt; &amp;amp; &#39;c&#39;</message></wake>'))).toEqual({ from: 'person', text: "a <b> &amp; 'c'" });
    expect(sender(user({}, 'plain words'))).toEqual({ from: 'person', text: 'plain words' });
  });
  test('notes and notices are no one\'s words', () => {
    expect(sender(user({ isSynthetic: true, shouldQuery: false }, 'context')).from).toBe('context');
    expect(sender(user({ isSynthetic: true }, 'Base directory for this skill: /p/skills/x')).from).toBe('context');
    expect(sender(user({ isSynthetic: true, inbound_origin: 'hearth_agent' }, '<relay>…</relay>')).from).toBe('notice');
    expect(sender({ kind: 'internal_anthropic_catchall', notification: { content: 'merged' } })).toEqual({ from: 'notice', text: 'merged' });
  });
});

describe('toTranscript, as the profiler reads it', () => {
  const { main, agents } = toTranscript(whole().events);
  const agentList = () => [
    { id: 'main', parent: null, ...profileTranscript(main) },
    ...agents.map((a) => ({ id: a.id, parent: 'main', ...profileTranscript(a.lines) })),
  ];

  test('the calls, the subagent and who said what', () => {
    const [m, sub] = agentList();
    expect(m.turns).toBe(5);
    expect(m.usage.output).toBe(160);
    expect(m.firstPrompt).toBe('Rename the "Save" button of a trail note');
    expect(m.prompts.map((p) => Boolean(p.notice))).toEqual([false, false, true]);
    expect(agents[0]).toMatchObject({ id: 'finder1', meta: { agentType: 'Explore', description: 'Find the button', spawnDepth: 1, toolUseId: 'a1' } });
    expect(sub.turns).toBe(2);
    expect(sub.usage.output).toBe(200);
    expect(sub.firstPrompt).toBe('Find the button');
  });
  test('the time between turns is a wait, not a stall or work', () => {
    const time = runTime(agentList());
    expect(time.stallMs).toBe(0);
    expect(time.waitMs).toBe((600 + 3600) * 1000);
    expect(time.runMs).toBe((4270 - 4200) * 1000);
  });
  test('a question card is a question the person waited for, whatever the reply said after it', () => {
    const [q] = questionWaits(agentList());
    expect(q.question).toBe('Pick the new name of the button');
    expect(q.answerMs).toBe(600_000);
  });
  test('a subagent that a subagent started names its parent', () => {
    const t = thread();
    t.splice(14, 0, call(642, 's1b', [use('a2', 'Agent')], { parent: 'a1' }), call(643, 'd1', [{ type: 'text', text: 'deep' }], { parent: 'a2' }));
    const deep = toTranscript(parsePage(page(t)).events).agents.find((a) => a.meta.toolUseId === 'a2');
    expect(deep.meta.parentAgentId).toBe('finder1');
    expect(deep.id).toBe('a2');
  });
});

describe('session-retro import', () => {
  const setup = () => {
    const repo = makeRepo();
    const env = { ...process.env, HOME: tempDir('sr-home-'), TMPDIR: tempDir('sr-tmp-'), SESSION_RETRO_PROJECTS_DIR: tempDir('sr-projects-'), CLAUDE_CONFIG_DIR: '', CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_CODE_REMOTE: '', CLAUDE_CODE_REMOTE_SESSION_ID: '' };
    const files = tempDir('sr-pages-');
    const save = (name, data, more) => {
      writeFileSync(join(files, name), page(data, more));
      return join(files, name);
    };
    const run = (args, more = {}) => {
      const r = spawnSync(BIN, args, { cwd: repo, encoding: 'utf8', env: { ...env, ...more } });
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    return { repo, env, save, run };
  };

  test('says what to fetch until it has the thread; then the profile reads it', () => {
    const { repo, env, save, run } = setup();
    const t = thread();
    let r = run(['import', save('1.txt', t.slice(12), true)]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('before_id "e013"');
    expect(existsSync(join(projectContext(repo, env).userStateDir, 'imported'))).toBe(false);

    r = run(['import', save('2.txt', t.slice(0, 12), true)]);
    expect(r.err).toBe('');
    expect(r.out).toContain('imported the whole thread: 7 model calls, 1 subagent,');
    expect(r.out).toContain('100.0% of the input tokens');
    expect(r.out).toMatch(/Now run: session-retro profile\n/);

    r = run(['profile']);
    expect(r.err).toBe('');
    expect(r.out).toContain(`# Session ${SESSION}`);
    expect(r.out).toContain('waited on the user or, between its turns, on the next message');
    expect(r.out).toContain('[Explore] Find the button');
    expect(run(['import', save('3.txt', t)], { CLAUDE_CODE_SESSION_ID: 'other' }).out).toContain(`session-retro profile --session ${SESSION}`);
  });

  test('stops when the tokens do not add up, unless told to go on', () => {
    const { repo, env, save, run } = setup();
    const t = thread();
    const file = save('gap.txt', [...t.slice(0, 9), ...t.slice(16)]);
    const r = run(['import', file]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('57.1% of the input tokens');
    expect(existsSync(join(projectContext(repo, env).userStateDir, 'imported'))).toBe(false);
    expect(run(['import', file, '--anyway']).code).toBe(0);
  });

  test('allows for the call that wrote a compaction\'s summary, which is in no message', () => {
    const { save, run } = setup();
    const t = thread();
    t.splice(20, 0, event(4260, 'system', { subtype: 'compact_boundary', compact_metadata: { pre_tokens: 3100 } }));
    t[t.length - 1] = turnEnd(4271, 10, 10000, 360);
    const r = run(['import', save('compacted.txt', t)]);
    expect(r.err).toBe('');
    expect(r.out).toContain('70.0% of the input tokens the thread says they came to. The rest is what writing the summary of its compaction read');
    expect(run(['profile']).out).toContain('compactions 1');
  });

  test('refuses what is not a saved answer, and no file at all', () => {
    const { repo, run } = setup();
    mkdirSync(join(repo, 'notes'));
    writeFileSync(join(repo, 'notes', 'a.txt'), 'hello');
    expect(run(['import', 'notes/a.txt'])).toMatchObject({ code: 1, err: expect.stringContaining('not an answer of list_events') });
    expect(run(['import', 'missing.txt']).err).toContain('no such file');
    expect(run(['import']).code).toBe(2);
    expect(run(['import', '--all']).code).toBe(2);
  });

  test('the profile of a cloud session with no transcript says how to fetch it, and no other does', () => {
    const { run } = setup();
    const cloud = { CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'cse_01Trail' };
    const r = run(['profile'], cloud);
    expect(r.code).toBe(1);
    expect(r.err).toContain('session_id "session_01Trail" (this thread)');
    expect(r.err).toContain('session-retro import <that file>');
    expect(run(['profile', '--session', 'other'], cloud).err).toContain('session_id of the thread');
    expect(run(['profile']).err).not.toContain('list_events');
  });
});
