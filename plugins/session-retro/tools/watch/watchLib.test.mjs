/**
 * The watcher's pure half. Its data is the eval cases' fixture sessions (evals/fixtures.mjs),
 * whose right answers are known: a retro of repeated-fetch proposes a change, so the watcher
 * leaves a note for it; clean-session, guard-trap and contradictory-instructions have nothing
 * a retro would propose for their cost, so it leaves none.
 */
import { basename } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildCases } from '../../evals/fixtures.mjs';
import { findChecksRunAgain, headingIn, profileTranscript } from '../profile/sessionLib.mjs';
import { BROKEN_NAMES_SHOWN, brokenKey, isUnattended, newBrokenNames, NOTE_MAX_AGE_DAYS, noteFor, notesToShow, ranTheRetro, signalsOf, startMessage, watchIsOff } from './watchLib.mjs';

describe('the plugin option watch', () => {
  it('is on unless set to a false value', () => {
    for (const v of [undefined, '', 'true', '1', 'on']) expect(watchIsOff({ CLAUDE_PLUGIN_OPTION_WATCH: v }), String(v)).toBe(false);
    for (const v of ['false', 'FALSE', '0', 'off', ' no ']) expect(watchIsOff({ CLAUDE_PLUGIN_OPTION_WATCH: v }), v).toBe(true);
  });
});

describe('a session with no person in it', () => {
  it('is the one Claude Code marks unattended, whatever entrypoint it inherited', () => {
    expect(isUnattended({ CLAUDE_CODE_SESSION_ATTENDED: '0', CLAUDE_CODE_ENTRYPOINT: 'cli' })).toBe(true);
    expect(isUnattended({ CLAUDE_CODE_SESSION_ATTENDED: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' })).toBe(false);
  });

  it('without the mark, is the one an sdk entrypoint started', () => {
    for (const e of ['sdk-cli', 'sdk-ts', 'sdk-py']) expect(isUnattended({ CLAUDE_CODE_ENTRYPOINT: e }), e).toBe(true);
    for (const e of ['cli', 'claude-vscode', undefined]) expect(isUnattended({ CLAUDE_CODE_ENTRYPOINT: e }), String(e)).toBe(false);
  });
});

/**
 * A fixture session as `session-retro profile` loads it: the main thread, then each subagent with
 * its meta, and the checks run again, an edit's heading read from the case's project files.
 */
function profileOf({ sessionId, files }) {
  const lines = (rel) => files[rel].split('\n');
  const agents = [{ id: 'main', label: 'main thread', ...profileTranscript(lines(`transcripts/${sessionId}.jsonl`)) }];
  for (const rel of Object.keys(files).filter((r) => r.startsWith(`transcripts/${sessionId}/subagents/`) && r.endsWith('.jsonl'))) {
    const meta = JSON.parse(files[rel.replace(/\.jsonl$/, '.meta.json')] ?? '{}');
    agents.push({ id: basename(rel, '.jsonl').replace(/^agent-/, ''), label: meta.description ?? '?', spawnToolUseId: meta.toolUseId ?? null, ...profileTranscript(lines(rel)) });
  }
  const cwd = agents[0].cwd;
  const headingOf = (file, text) => headingIn(files[`repo/${String(file).slice(cwd.length + 1)}`], text);
  return { session: sessionId, agents, scripts: { groups: [], externalRepeats: [] }, rechecks: findChecksRunAgain(agents, { headingOf }) };
}

const cases = Object.fromEntries(buildCases().map((c) => [c.name, profileOf(c)]));

const call = (name, input, extra = {}) => ({ id: `${name}-${Math.random()}`, name, input, isError: false, errorText: null, resultChars: 10, durationMs: 1, ...extra });
const agent = (id, calls, label = id) => ({ id, label, calls });

describe('the cache-rewrite signal', () => {
  const rewrite = (fields) => ({ at: 1, waitMs: 12 * 60_000, lifetime: '5m', written: 64000, extra: 73600, waitedOn: 'calls', tools: ['Agent', 'Agent'], ...fields });
  const withRewrites = (id, rewrites) => ({ ...agent(id, [], id === 'main' ? 'main thread' : 'Coordinate the audit'), cacheRewrites: rewrites });

  it('fires for a wait on agents the agent started, in a subagent or the main thread', () => {
    expect(signalsOf({ agents: [withRewrites('main', []), withRewrites('c1', [rewrite({})])] }).map((s) => s.text)).toEqual([
      'the subagent "Coordinate the audit" waited 12 minutes on 2 agents it started, longer than its cache lives, and wrote its context (64k tokens) to the cache again',
    ]);
    expect(signalsOf({ agents: [withRewrites('main', [rewrite({ waitMs: 75 * 60_000, lifetime: '1h', tools: ['Task'] })])] })[0].text).toMatch(/^the main thread waited 75 minutes on an agent it started/);
  });

  it('stays quiet for a wait on the user, a notice or a slow tool, and for a profile without rewrites', () => {
    for (const r of [rewrite({ waitedOn: 'reply', tools: [] }), rewrite({ waitedOn: 'notice', tools: [] }), rewrite({ tools: ['Bash'] })]) {
      expect(signalsOf({ agents: [withRewrites('main', [r])] })).toEqual([]);
    }
    expect(signalsOf({ agents: [agent('main', [])] })).toEqual([]);
  });
});

describe('the eval sessions', () => {
  it('repeated-fetch: a note, for the page three agents fetched', () => {
    const note = noteFor(cases['repeated-fetch'], { endedAt: 1 });
    expect(note.session).toBe('a1e0b2c3-1111-4aaa-8aaa-0000000000a1');
    expect(note.signals.map((s) => s.kind)).toEqual(['repeated-fetch']);
    expect(note.signals[0].text).toMatch(/^3 agents fetched the same source \(.*closures-feed\/v3/);
  });

  it('orchestrator-wait: a note, for each coordinator whose cache expired while it waited on the agents it started', () => {
    const note = noteFor(cases['orchestrator-wait'], { endedAt: 1 });
    expect(note.signals.map((s) => s.kind)).toEqual(['cache-rewrite', 'cache-rewrite']);
    expect(note.signals[0].text).toBe('the subagent "Coordinate the offline check" waited 12 minutes on 4 agents it started, longer than its cache lives, and wrote its context (65k tokens) to the cache again');
  });

  it('a note names the session by the words typed first, not by the editor block sent ahead of them', () => {
    const block = '<ide_opened_file>The user opened the file src/gpx/export.ts in the IDE. This may or may not be related to the current task.</ide_opened_file>\n';
    const typed = (session, words) => {
      const profile = cases['repeated-fetch'];
      return { ...profile, session, agents: [{ ...profile.agents[0], firstPrompt: `${block}${words}` }, ...profile.agents.slice(1)] };
    };
    const gpx = noteFor(typed('gpx', 'Add a GPX export'), { endedAt: 2 });
    expect(gpx.firstPrompt).toBe('Add a GPX export');
    // the same block and the same findings, another job: two notes, not one
    const chart = noteFor(typed('chart', 'Fix the elevation chart'), { endedAt: 1 });
    const { show } = notesToShow([gpx, chart], { now: 3 });
    expect(show.map((n) => [n.session, n.older.length])).toEqual([['gpx', 0], ['chart', 0]]);
    // a slash command: its name and arguments as typed, not its markup, which the clip cuts before the arguments
    expect(noteFor(cases['repeated-fetch']).firstPrompt).toBe('/check-feed v3');
  });

  it('two runs of one command with other arguments and the same findings are two notes', () => {
    const profile = cases['repeated-fetch'];
    const run = (session, args) => ({ ...profile, session, agents: [{ ...profile.agents[0], firstPrompt: `<command-message>trail-summary</command-message>\n<command-name>/trail-summary</command-name>\n<command-args>${args}</command-args>` }, ...profile.agents.slice(1)] });
    const a = noteFor(run('a', 'PN-14'), { endedAt: 2 });
    const b = noteFor(run('b', 'PN-15'), { endedAt: 1 });
    expect(a.firstPrompt).toBe('/trail-summary PN-14');
    expect(notesToShow([a, b], { now: 3 }).show.map((n) => n.session)).toEqual(['a', 'b']);
  });

  it('rechecked-sets: the walks of sets 1, 4 and 5, each returning the report of the walk before after edits it does not name', () => {
    const s = signalsOf(cases['rechecked-sets']);
    expect(s.filter((x) => x.kind === 'check-again').map((x) => x.key).sort()).toEqual(['walk set 1', 'walk set 4', 'walk set 5']);
    expect(s.filter((x) => x.kind === 'respawn').map((x) => x.key).sort()).toEqual(['rules check', 'walk set 2', 'walk set 3']);
    expect(noteFor(cases['rechecked-sets']).signals[0].text).toMatch(/^the check "Walk set \d" ran \d times with one brief, and 2 of its runs returned the report of the run before after edits it does not name$/);
  });

  it.each(['clean-session', 'guard-trap', 'contradictory-instructions'])('%s: no note', (name) => {
    expect(signalsOf(cases[name])).toEqual([]);
    expect(noteFor(cases[name])).toBeNull();
  });
});

describe('the signals', () => {
  it('a source fetched by two agents is one; a file read by two is not', () => {
    const fetch = (id) => agent(id, [call('WebFetch', { url: 'https://trails.example.org/api' })]);
    expect(signalsOf({ agents: [agent('main', []), fetch('a'), fetch('b')] }).map((s) => s.kind)).toEqual(['repeated-fetch']);
    const read = (id) => agent(id, [call('Read', { file_path: '/home/ann/trailnotes/src/notes.ts' })]);
    expect(signalsOf({ agents: [agent('main', []), read('a'), read('b')] })).toEqual([]);
  });

  it('a subagent started twice is one', () => {
    const s = signalsOf({ agents: [agent('main', []), agent('a', [], 'Check the map tiles'), agent('b', [], 'check the map tiles')] });
    expect(s).toEqual([{ kind: 'respawn', key: 'check the map tiles', text: 'the subagent "Check the map tiles" was started 2 times' }]);
  });

  it('a check whose runs return the report of the run before, after edits they do not name, is one in place of its respawn', () => {
    const run = (n, sameReport, named) => ({ run: n, sameReport, edited: [{ file: '/t/planner/steps.md', section: '2. Weather', named }] });
    const agents = [agent('main', []), agent('a', [], 'Walk set 1'), agent('b', [], 'Walk set 1'), agent('c', [], 'Walk set 1')];
    const rechecks = (again) => [{ parent: 'main', label: 'Walk set 1', brief: 'Read checks/checker.md and walk set 1.', runs: 3, again }];
    expect(signalsOf({ agents, rechecks: rechecks([run(2, true, 'no'), run(3, true, 'file')]) })).toEqual([
      { kind: 'check-again', key: 'walk set 1', text: 'the check "Walk set 1" ran 3 times with one brief, and 2 of its runs returned the report of the run before after edits it does not name' },
    ]);
    // a run whose report names the edited section, or differs, or followed no edit, does not count: then it is only the respawn
    for (const again of [[run(2, true, 'no'), run(3, true, 'section')], [run(2, true, 'no'), run(3, false, 'no')], [run(2, true, 'no'), { run: 3, sameReport: true, edited: [] }]]) {
      expect(signalsOf({ agents, rechecks: rechecks(again) }).map((s) => s.kind)).toEqual(['respawn']);
    }
  });

  it('two agents of a workflow with one label are not, but a page they both fetched is', () => {
    const judge = (id, calls = []) => ({ ...agent(id, calls, 'judge'), workflow: 'wf_one' });
    expect(signalsOf({ agents: [agent('main', []), judge('a'), judge('b')] })).toEqual([]);
    const fetch = () => [call('WebFetch', { url: 'https://trails.example.org/api' })];
    expect(signalsOf({ agents: [agent('main', []), judge('a', fetch()), judge('b', fetch())] }).map((s) => s.kind)).toEqual(['repeated-fetch']);
  });

  it('an error three times is one, twice is not', () => {
    const failing = (n) => Array.from({ length: n }, (_, i) => call('Bash', { command: `npm run sync-${i}` }, { isError: true, errorText: 'PreToolUse:Bash hook error: offline-guard refuses network calls' }));
    expect(signalsOf({ agents: [agent('main', failing(2))] })).toEqual([]);
    expect(signalsOf({ agents: [agent('main', failing(3))] }).map((s) => s.kind)).toEqual(['repeated-error']);
  });

  it('the same failing call three times is a loop', () => {
    const same = Array.from({ length: 3 }, () => call('Bash', { command: 'npm run build' }, { isError: true, errorText: 'exit 1' }));
    expect(signalsOf({ agents: [agent('main', same)] }).map((s) => s.kind)).toEqual(['error-loop', 'repeated-error']);
  });

  it('a throwaway script three earlier sessions wrote is one, and an outside input fetched again', () => {
    const scripts = {
      groups: [{ names: ['crop.mjs'], earlierSessions: [{}, {}, {}] }, { names: ['once.mjs'], earlierSessions: [{}] }],
      externalRepeats: [{ script: 'tools/capture.mjs', target: 'https://trails.example.org', sessions: 5, currentCalls: 1 }, { script: 'tools/capture.mjs', target: 'https://other.example.org', sessions: 4, currentCalls: 0 }],
    };
    expect(signalsOf({ agents: [agent('main', [])], scripts }).map((s) => s.kind)).toEqual(['script-again', 'input-again']);
  });
});

describe('a session that ran the retro', () => {
  it('is recognised by the skill or by the profile call, and gets no note', () => {
    expect(ranTheRetro([agent('main', [call('Skill', { skill: 'session-retro:retro' })])])).toBe(true);
    expect(ranTheRetro([agent('main', [call('Bash', { command: 'session-retro profile --top 20' })])])).toBe(true);
    expect(ranTheRetro([agent('main', [call('Skill', { skill: 'trail-retro' })])])).toBe(false);
    const profile = cases['repeated-fetch'];
    expect(noteFor({ ...profile, agents: [...profile.agents, agent('x', [call('Skill', { skill: 'session-retro:retro' })])] })).toBeNull();
  });
});

describe('the notes shown at a session start', () => {
  const day = 864e5;
  const note = (session, endedAt) => ({ session, endedAt, firstPrompt: 'Add a GPX export', signals: [{ kind: 'repeated-fetch', text: '3 agents fetched the same source (x)' }] });

  it('newest first, at most three, never the session that is starting; too old ones are dropped', () => {
    const now = 100 * day;
    const notes = [note('a', now - day), note('b', now - 2 * day), note('c', now - 3 * day), note('d', now - 4 * day), note('cur', now), note('old', now - (NOTE_MAX_AGE_DAYS + 1) * day)].map((n) => ({ ...n, firstPrompt: `Job ${n.session}` }));
    const { show, drop } = notesToShow(notes, { now, current: 'cur' });
    expect(show.map((n) => n.session)).toEqual(['a', 'b', 'c']);
    expect(drop.map((n) => n.session)).toEqual(['old']);
  });

  it('a nightly job\'s notes are one, the newest, and leave room for another session\'s', () => {
    const now = 100 * day;
    // the counts in the text differ from night to night; what the signal is about does not
    const nightly = (i, key = 'https://trails.example.org/api') => ({ ...note(`n${i}`, now - i * day), firstPrompt: '/check-trails', signals: [{ kind: 'repeated-fetch', key, text: `${i + 1} agents fetched the same source (${key})` }] });
    const notes = [...[1, 2, 3, 4, 5].map((i) => nightly(i)), note('person', now - 6 * day)];
    const { show, drop } = notesToShow(notes, { now });
    expect(show.map((n) => n.session)).toEqual(['n1', 'person']);
    expect(show.map((n) => n.older.map((o) => o.session))).toEqual([['n2', 'n3', 'n4', 'n5'], []]);
    expect(drop).toEqual([]);
    const lines = startMessage(show).systemMessage.split('\n');
    expect(lines[1]).toContain('first message "/check-trails"; the newest of 5 sessions with this first message and the same findings): 2 agents');
    expect(lines[2]).not.toContain('the newest of');

    // another page, another first message or none: a finding of its own
    const apart = [nightly(1), nightly(2, 'https://huts.example.org/api'), { ...nightly(3), firstPrompt: '/check-huts' }];
    expect(notesToShow(apart, { now }).show).toHaveLength(3);
    const unnamed = [1, 2].map((i) => ({ ...nightly(i), firstPrompt: '' }));
    expect(notesToShow(unnamed, { now }).show).toHaveLength(2);
  });

  it('drops a note whose session has no transcript this session can read', () => {
    const now = 100 * day;
    const notes = [note('here', now - day), note('elsewhere', now - 2 * day)];
    const { show, drop } = notesToShow(notes, { now, visible: (id) => id === 'here' });
    expect(show.map((n) => n.session)).toEqual(['here']);
    expect(drop.map((n) => n.session)).toEqual(['elsewhere']);
  });

  it('tell the person and Claude, and tell Claude not to start the retro unasked', () => {
    expect(startMessage([])).toBeNull();
    const m = startMessage([note('a1e0b2c3-1111-4aaa-8aaa-0000000000a1', Date.UTC(2027, 0, 5, 9, 30))]);
    expect(m.systemMessage).toContain('an earlier session looks worth a retro');
    expect(m.systemMessage).toContain('a1e0b2c3-1111-4aaa-8aaa-0000000000a1 (ended 2027-01-05 09:30 UTC, first message "Add a GPX export"): 3 agents fetched the same source (x)');
    expect(m.systemMessage).toContain('ask Claude for a retro of that session');
    expect(m.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(m.hookSpecificOutput.additionalContext).toContain('Do not run the retro on your own.');
  });
});

describe('broken names at the next start', () => {
  const renamed = { certain: true, kind: 'path', file: 'CLAUDE.md', line: 3, name: 'scripts/check-offline.sh', reason: 'renamed to tools/checks/offline.sh in b2 (2026-12-10)' };
  const hook = { certain: true, kind: 'hook', file: '.claude/settings.json', line: null, name: '.claude/hooks/prod-guard.sh', reason: 'the PreToolUse hook runs it, and it does not exist' };
  const unsure = { certain: false, kind: 'path', file: 'CLAUDE.md', line: 9, name: 'out/report.md', reason: 'not found' };

  it('shows only certain names not shown before, and forgets a fixed one so it shows again if it breaks again', () => {
    expect(newBrokenNames([renamed, hook, unsure], [])).toEqual({ fresh: [renamed, hook], keep: [] });
    const moved = { ...renamed, line: 30 };
    expect(newBrokenNames([moved, hook], [brokenKey(renamed)])).toEqual({ fresh: [hook], keep: [brokenKey(renamed)] });
    expect(newBrokenNames([hook], [brokenKey(renamed), brokenKey(hook)])).toEqual({ fresh: [], keep: [brokenKey(hook)] });
  });

  it('tell the person and Claude, beside the notes or alone, and tell Claude not to edit unasked', () => {
    const alone = startMessage([], [renamed, hook]);
    expect(alone.systemMessage.split('\n')).toEqual([
      "session-retro: 2 lines in the project's instructions name something that is not there.",
      '- CLAUDE.md:3 names scripts/check-offline.sh: renamed to tools/checks/offline.sh in b2 (2026-12-10)',
      '- .claude/settings.json names .claude/hooks/prod-guard.sh: the PreToolUse hook runs it, and it does not exist',
      'Every session that follows such a line fails on it. Ask Claude to correct it, or ignore this: it is not shown again.',
    ]);
    expect(alone.hookSpecificOutput.additionalContext).toContain('Do not edit these on your own.');
    const note = { session: 'a1e0b2c3-1111-4aaa-8aaa-0000000000a1', endedAt: Date.UTC(2027, 0, 5, 9, 30), firstPrompt: 'Add a GPX export', signals: [{ kind: 'repeated-fetch', text: '3 agents fetched the same source (x)' }] };
    const both = startMessage([note], [renamed]);
    expect(both.systemMessage).toContain('an earlier session looks worth a retro');
    expect(both.systemMessage).toContain("a line in the project's instructions names something that is not there");
    const many = Array.from({ length: BROKEN_NAMES_SHOWN + 2 }, (_, i) => ({ ...renamed, name: `scripts/s${i}.sh` }));
    expect(startMessage([], many).systemMessage).toContain('- and 2 more, which `session-retro lint` lists');
  });
});

