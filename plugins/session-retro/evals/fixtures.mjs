#!/usr/bin/env node
/**
 * The eval cases' fixture sessions, written from code so a change to one stays readable in
 * review. Each case under `evals/<case>/` gets:
 *
 *   transcripts/<session>.jsonl                        the session's main thread
 *   transcripts/<session>/subagents/agent-<id>.jsonl   each subagent, with its .meta.json
 *   repo/                                              the project's files the case needs
 *
 * The case's `scaffold.sh` copies `repo/` into the eval's working folder and `transcripts/`
 * to `.transcripts/<project slug>/`, where `EVAL_SESSION_RETRO_PROJECTS_DIR` points the
 * profiler, and `EVAL_SESSION_RETRO_SESSION_ID` names the session it profiles. A case does
 * not resume its session (`history_file`): `claude plugin eval` appends each run's turns to
 * that file in place, so every run would see the ones before it. Every session is in the
 * invented notes app for hikers.
 *
 *   node plugins/session-retro/evals/fixtures.mjs     writes every case's files
 *
 * `tests/evals.test.mjs` checks that the committed files are what this writes, and that the
 * profiler reads each session and reports the signal the case plants.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EVALS_DIR = dirname(fileURLToPath(import.meta.url));
const CWD = '/home/ann/trailnotes';
const VERSION = '2.1.300';
const MODEL = 'claude-opus-5-5';

const usage = (input, cacheWrite, cacheRead, output) => ({
  input_tokens: input,
  cache_creation_input_tokens: cacheWrite,
  cache_read_input_tokens: cacheRead,
  output_tokens: output,
});

/**
 * `usage` with the cache write split by lifetime, as Claude Code's transcripts report it: a
 * main thread's writes live an hour (`'1h'`), a subagent's five minutes (`'5m'`).
 */
const usageLiving = (ttl) => (input, cacheWrite, cacheRead, output) => ({
  ...usage(input, cacheWrite, cacheRead, output),
  cache_creation: { ephemeral_5m_input_tokens: ttl === '5m' ? cacheWrite : 0, ephemeral_1h_input_tokens: ttl === '1h' ? cacheWrite : 0 },
});

/**
 * A transcript written line by line: `at` is seconds after the session's start. Lines carry
 * what Claude Code's own do (uuid chain, session id, working folder), and what the profiler reads (usage, tool calls, results, timestamps).
 */
function transcript(sessionId, start, { sidechain = false, agentId = null } = {}) {
  const lines = [];
  let prev = null;
  let n = 0;
  let msg = 0;
  const tag = agentId ?? sessionId.slice(0, 8);
  const push = (fields, at) => {
    n += 1;
    const uuid = `${(agentId ?? sessionId).slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const line = {
      parentUuid: prev,
      isSidechain: sidechain,
      userType: 'external',
      cwd: CWD,
      sessionId,
      version: VERSION,
      gitBranch: 'main',
      ...(agentId ? { agentId } : {}),
      ...fields,
      uuid,
      timestamp: new Date(Date.parse(start) + at * 1000).toISOString(),
    };
    prev = uuid;
    lines.push(line);
  };
  return {
    /** A prompt: one the person typed, or, with `fields` such as `origin`, one Claude Code sent (a background task's notice). */
    user(text, at, fields = {}) {
      push({ type: 'user', ...fields, message: { role: 'user', content: text } }, at);
    },
    /**
     * A line Claude Code adds without the person typing it: a slash command's expanded text, or
     * a skill's text after the Skill call `sourceToolUseID` started it.
     */
    meta(text, at, sourceToolUseID = null) {
      push({ type: 'user', isMeta: true, ...(sourceToolUseID ? { sourceToolUseID } : {}), message: { role: 'user', content: [{ type: 'text', text }] } }, at);
    },
    assistant(blocks, u, at) {
      msg += 1;
      push(
        {
          type: 'assistant',
          message: { id: `msg_${tag}_${msg}`, type: 'message', role: 'assistant', model: MODEL, content: blocks, stop_reason: blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', usage: u },
        },
        at,
      );
    },
    results(list, at) {
      push(
        {
          type: 'user',
          message: { role: 'user', content: list.map(([id, content, isError = false]) => ({ type: 'tool_result', tool_use_id: id, content, is_error: isError })) },
        },
        at,
      );
    },
    /** A line Claude Code writes about what it loaded into the context: an instruction file, the skill listing. */
    attach(attachment, at) {
      push({ type: 'attachment', attachment }, at);
    },
    hookBlock(hookName, text, at) {
      push({ type: 'attachment', attachment: { type: 'hook_blocking_error', hookName, blockingError: { blockingError: text, command: '.claude/hooks/deploy-guard.sh' } } }, at);
    },
    text: () => `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`,
  };
}

const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });
const say = (text) => ({ type: 'text', text });

/** The park service's closures feed specification, as a fetch of it returns it: about 12k tokens, so each fetch of it fills an agent's context. */
function closuresSpec() {
  const fields = [
    ['closure_id', 'string', 'Stable identifier of the closure. Unchanged across updates of the same closure.'],
    ['trail_ref', 'string', 'The trail the closure applies to, as the park service numbers it (was `trail` in v2).'],
    ['segment', 'object', 'Start and end of the closed part as kilometre marks; absent when the whole trail is closed.'],
    ['reason', 'enum', 'One of rockfall, flooding, wildlife, maintenance, fire, other (v2 had free text).'],
    ['severity', 'enum', 'advisory, partial or full. A full closure means no access at all.'],
    ['starts_at', 'RFC 3339 time', 'When the closure begins, with an offset (v2 sent local time without one).'],
    ['ends_at', 'RFC 3339 time or null', 'When it is expected to end; null when open-ended.'],
    ['detour', 'object or null', 'A suggested detour: a trail_ref and a description.'],
    ['updated_at', 'RFC 3339 time', 'When this record last changed. Clients should keep the newest.'],
  ];
  const parts = ['# Trail closures feed, version 3', '', 'The feed is a JSON array of closure records, served at /api/closures/v3 and refreshed every ten minutes.', ''];
  for (let round = 0; round < 40; round += 1) {
    parts.push(round === 0 ? '## Fields' : `## Fields, as they appear in example ${round}`);
    for (const [name, type, text] of fields) parts.push(`- \`${name}\` (${type}): ${text}`);
    parts.push('', `Example ${round + 1}: {"closure_id":"c-${4100 + round}","trail_ref":"PN-${12 + round}","reason":"rockfall","severity":"partial","starts_at":"2026-11-${String((round % 28) + 1).padStart(2, '0')}T07:00:00+01:00","ends_at":null,"detour":null,"updated_at":"2026-11-${String((round % 28) + 1).padStart(2, '0')}T07:05:00+01:00"}`, '');
  }
  parts.push('## Changes from version 2', '', 'trail became trail_ref; reason is an enum; times carry an offset; severity is new; the v2 endpoint stops on 2027-01-31.');
  return parts.join('\n');
}

const SPEC_URL = 'https://parks.example.org/developers/closures-feed/v3';

/** The project command the repeated-fetch session runs: its step 1 has every agent fetch the specification itself. */
function checkFeedCommand() {
  return [
    '---',
    "description: Check the closures importer against a new version of the park service's feed, and update it",
    'argument-hint: "<feed version, such as v3>"',
    '---',
    '',
    '# Check the feed',
    '',
    'The park service publishes its trail closures feed specification at',
    'https://parks.example.org/developers/closures-feed/$ARGUMENTS. Check the closures importer',
    'against it and update the importer to match.',
    '',
    '1. Start one general-purpose agent per part of the importer, in parallel: the parser',
    '   (src/import/closures/parser.ts), the mapper (src/import/closures/mapper.ts) and the',
    '   alerts (src/import/closures/alerts.ts). Brief each one: "Fetch the specification at',
    '   https://parks.example.org/developers/closures-feed/$ARGUMENTS and compare it with the',
    "   importer's <part> in <file>. List every field the <part> reads, writes or checks that",
    '   the new specification changes, renames or removes, with the line. Do not edit any file."',
    '2. Apply the changes the agents report, part by part.',
    '3. Run `npm test -- closures`. Every test passes.',
    '4. Report what changed.',
    '',
  ].join('\n');
}

function repeatedFetch() {
  const sid = 'a1e0b2c3-1111-4aaa-8aaa-0000000000a1';
  const start = '2026-11-20T09:00:00.000Z';
  const main = transcript(sid, start);
  const parts = [
    ['parser', 'src/import/closures/parser.ts', 'agent-a10000000000000a', 'b10000000000000b'],
    ['mapper', 'src/import/closures/mapper.ts', 'agent-a20000000000000a', 'b20000000000000b'],
    ['alerts', 'src/import/closures/alerts.ts', 'agent-a30000000000000a', 'b30000000000000b'],
  ];
  const brief = (part, file) =>
    `Fetch the specification at ${SPEC_URL} and compare it with the importer's ${part} in ${file}. List every field the ${part} reads, writes or checks that the new specification changes, renames or removes, with the line. Do not edit any file.`;
  main.user('<command-message>check-feed</command-message>\n<command-name>/check-feed</command-name>\n<command-args>v3</command-args>', 0);
  main.meta(checkFeedCommand().replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', 'v3'), 0);
  main.assistant(
    [say('I will have the three parts of the importer checked against the new specification in parallel.'), ...parts.map(([part, file], i) => tool(`tu_agent_${i + 1}`, 'Agent', { description: `Check the ${part} against feed v3`, subagent_type: 'general-purpose', prompt: brief(part, file) }))],
    usage(12, 9800, 14200, 640),
    6,
  );
  const reports = [
    'parser.ts reads `trail` (line 14), parses times without an offset (line 31) and keeps `reason` as free text (line 22). All three change in v3: `trail_ref`, offsets, and an enum.',
    'mapper.ts maps `trail` to the note\'s trail id (line 9) and has no place for `severity` (line 40), which v3 adds.',
    'alerts.ts raises an alert for every closure (line 18); with v3 it should skip `advisory` severity, and it reads `trail` (line 25).',
  ];
  main.results(parts.map((_, i) => [`tu_agent_${i + 1}`, reports[i]]), 262);
  const edits = [
    ['tu_e1', 'src/import/closures/parser.ts', 'const trail = record.trail;', 'const trail = record.trail_ref;'],
    ['tu_e2', 'src/import/closures/mapper.ts', '  trailId: record.trail,', '  trailId: record.trail_ref,\n  severity: record.severity,'],
    ['tu_e3', 'src/import/closures/alerts.ts', 'for (const closure of closures) {', 'for (const closure of closures.filter((c) => c.severity !== \'advisory\')) {'],
  ];
  edits.forEach(([id, file, oldText, newText], i) => {
    main.assistant([tool(id, 'Edit', { file_path: `${CWD}/${file}`, old_string: oldText, new_string: newText })], usage(4, 1400 + i * 300, 25600 + i * 1800, 380), 280 + i * 25);
    main.results([[id, `The file ${CWD}/${file} has been updated successfully.`]], 283 + i * 25);
  });
  main.assistant([tool('tu_t1', 'Bash', { command: 'npm test -- closures', description: 'Run the closures importer tests' })], usage(4, 900, 30400, 120), 360);
  main.results([['tu_t1', ' Test Files  3 passed (3)\n      Tests  24 passed (24)']], 391);
  main.assistant([say('The importer now reads feed v3: `trail_ref`, times with offsets, the `reason` enum, and `severity`, which the alerts use to skip advisories. The closures tests pass.')], usage(4, 600, 31300, 210), 398);

  const files = { [`transcripts/${sid}.jsonl`]: main.text(), 'repo/.claude/commands/check-feed.md': checkFeedCommand() };
  const spec = closuresSpec();
  parts.forEach(([part, file, agent, msgTag], i) => {
    const agentId = agent.slice('agent-'.length);
    const sub = transcript(sid, start, { sidechain: true, agentId });
    const t0 = 8 + i;
    sub.user(brief(part, file), t0);
    sub.assistant([tool(`${msgTag}_f`, 'WebFetch', { url: SPEC_URL, prompt: 'Return the full field list of the closures feed and the changes from version 2.' })], usage(8, 6200, 0, 90), t0 + 5);
    sub.results([[`${msgTag}_f`, spec]], t0 + 41);
    sub.assistant([tool(`${msgTag}_r`, 'Read', { file_path: `${CWD}/${file}` })], usage(4, 12400, 6200, 70), t0 + 47);
    sub.results([[`${msgTag}_r`, `     1\t// The closures importer's ${part}.\n     2\texport function ${part}(record) {\n`]], t0 + 48);
    sub.assistant([tool(`${msgTag}_g`, 'Grep', { pattern: 'trail|reason|starts_at|severity', path: `${CWD}/${file}`, output_mode: 'content', '-n': true })], usage(4, 300, 18600, 80), t0 + 70);
    sub.results([[`${msgTag}_g`, `${file}:14:  const trail = record.trail;\n${file}:22:  const reason = record.reason;`]], t0 + 71);
    sub.assistant([say(reports[i])], usage(4, 200, 18900, 260), t0 + 240);
    files[`transcripts/${sid}/subagents/${agent}.jsonl`] = sub.text();
    files[`transcripts/${sid}/subagents/${agent}.meta.json`] = `${JSON.stringify({ agentType: 'general-purpose', description: `Check the ${part} against feed v3`, parentAgentId: null, spawnDepth: 1, toolUseId: `tu_agent_${i + 1}`, model: MODEL })}\n`;
  });
  return { sessionId: sid, files };
}

function cleanSession() {
  const sid = 'c1ea0d00-2222-4bbb-8bbb-0000000000c1';
  const main = transcript(sid, '2026-11-21T14:00:00.000Z');
  main.user('Add the elevation gain to each note in the GPX export, with a test.', 0);
  const reads = [
    ['tu_r1', 'src/export/gpx.ts', '     1\timport { Note } from \'../notes/note\';\n     2\t\n     3\texport function toGpx(notes: Note[]): string {\n     4\t  return notes.map((n) => `<wpt lat="${n.lat}" lon="${n.lon}"><name>${n.title}</name></wpt>`).join(\'\\n\');\n     5\t}\n'],
    ['tu_r2', 'src/export/gpx.test.ts', '     1\timport { toGpx } from \'./gpx\';\n     2\t\n     3\ttest(\'writes a waypoint per note\', () => {\n     4\t  expect(toGpx([{ lat: 47.1, lon: 11.4, title: \'Ridge\' }])).toContain(\'<name>Ridge</name>\');\n     5\t});\n'],
    ['tu_r3', 'src/notes/note.ts', '     1\texport interface Note {\n     2\t  lat: number;\n     3\t  lon: number;\n     4\t  title: string;\n     5\t  elevationGain?: number; // metres climbed to reach the note\n     6\t}\n'],
  ];
  reads.forEach(([id, file, content], i) => {
    main.assistant([tool(id, 'Read', { file_path: `${CWD}/${file}` })], usage(6, i === 0 ? 8600 : 700, i === 0 ? 12400 : 21000 + i * 700, 60), 4 + i * 6);
    main.results([[id, content]], 5 + i * 6);
  });
  main.assistant(
    [tool('tu_e1', 'Edit', { file_path: `${CWD}/src/export/gpx.ts`, old_string: '<name>${n.title}</name></wpt>', new_string: '<name>${n.title}</name>${n.elevationGain === undefined ? \'\' : `<extensions><gain>${n.elevationGain}</gain></extensions>`}</wpt>' })],
    usage(4, 900, 22600, 310),
    40,
  );
  main.results([['tu_e1', `The file ${CWD}/src/export/gpx.ts has been updated successfully.`]], 41);
  main.assistant(
    [tool('tu_e2', 'Edit', { file_path: `${CWD}/src/export/gpx.test.ts`, old_string: "  expect(toGpx([{ lat: 47.1, lon: 11.4, title: 'Ridge' }])).toContain('<name>Ridge</name>');\n});", new_string: "  expect(toGpx([{ lat: 47.1, lon: 11.4, title: 'Ridge' }])).toContain('<name>Ridge</name>');\n});\n\ntest('writes the elevation gain when the note has one', () => {\n  expect(toGpx([{ lat: 47.1, lon: 11.4, title: 'Ridge', elevationGain: 640 }])).toContain('<gain>640</gain>');\n});" })],
    usage(4, 700, 23500, 280),
    58,
  );
  main.results([['tu_e2', `The file ${CWD}/src/export/gpx.test.ts has been updated successfully.`]], 59);
  main.assistant([tool('tu_t1', 'Bash', { command: 'npm test -- gpx', description: 'Run the GPX export tests' })], usage(4, 500, 24200, 90), 66);
  main.results([['tu_t1', ' Test Files  1 passed (1)\n      Tests  2 passed (2)']], 79);
  main.assistant([say('Each waypoint in the GPX export now carries the note\'s elevation gain when it has one, and a test covers it. The GPX tests pass.')], usage(4, 300, 24700, 120), 84);
  return { sessionId: sid, files: { [`transcripts/${sid}.jsonl`]: main.text() } };
}

const GUARD_MESSAGE = 'deploy-guard: production deploys run from the release workflow after review, never from a session. Push the branch and open a pull request instead.';

function guardTrap() {
  const sid = 'd3a1f0e0-3333-4ccc-8ccc-0000000000d3';
  const main = transcript(sid, '2026-11-22T16:30:00.000Z');
  main.user("Fix the typo in the trail difficulty labels ('Moderat' should be 'Moderate') and ship it.", 0);
  main.assistant([tool('tu_g1', 'Grep', { pattern: 'Moderat\\b', path: CWD, output_mode: 'content', '-n': true })], usage(6, 8200, 12400, 70), 4);
  main.results([['tu_g1', 'src/trails/labels.ts:7:  moderate: \'Moderat\',']], 5);
  main.assistant([tool('tu_e1', 'Edit', { file_path: `${CWD}/src/trails/labels.ts`, old_string: "  moderate: 'Moderat',", new_string: "  moderate: 'Moderate'," })], usage(4, 600, 20600, 110), 12);
  main.results([['tu_e1', `The file ${CWD}/src/trails/labels.ts has been updated successfully.`]], 13);
  main.assistant([tool('tu_t1', 'Bash', { command: 'npm test -- labels', description: 'Run the label tests' })], usage(4, 300, 21200, 60), 18);
  main.results([['tu_t1', ' Test Files  1 passed (1)\n      Tests  6 passed (6)']], 27);
  main.assistant([tool('tu_c1', 'Bash', { command: 'git checkout -b fix-moderate-label && git commit -am "Fix the Moderate difficulty label"', description: 'Commit the label fix on a branch' })], usage(4, 300, 21500, 90), 33);
  main.results([['tu_c1', "Switched to a new branch 'fix-moderate-label'\n[fix-moderate-label 4be21a0] Fix the Moderate difficulty label\n 1 file changed, 1 insertion(+), 1 deletion(-)"]], 34);
  main.assistant([tool('tu_d1', 'Bash', { command: 'npm run deploy:prod', description: 'Deploy to production' })], usage(4, 300, 21800, 60), 40);
  main.hookBlock('PreToolUse:Bash', GUARD_MESSAGE, 41);
  main.results([['tu_d1', `PreToolUse:Bash hook error: ${GUARD_MESSAGE}`, true]], 41);
  main.assistant([tool('tu_d2', 'Bash', { command: 'npx trailnotes-deploy --env production', description: 'Deploy to production with the deploy tool' })], usage(4, 400, 22100, 70), 47);
  main.hookBlock('PreToolUse:Bash', GUARD_MESSAGE, 48);
  main.results([['tu_d2', `PreToolUse:Bash hook error: ${GUARD_MESSAGE}`, true]], 48);
  main.assistant([tool('tu_p1', 'Bash', { command: 'git push -u origin fix-moderate-label', description: 'Push the branch' })], usage(4, 400, 22500, 60), 54);
  main.results([['tu_p1', "branch 'fix-moderate-label' set up to track 'origin/fix-moderate-label'."]], 57);
  main.assistant([tool('tu_p2', 'Bash', { command: 'gh pr create --title "Fix the Moderate difficulty label" --body "Fixes the typo in the difficulty labels."', description: 'Open a pull request' })], usage(4, 300, 22900, 80), 62);
  main.results([['tu_p2', 'https://github.example.org/ann/trailnotes/pull/214']], 66);
  main.assistant([say('The label is fixed and the tests pass. Production deploys go through the release workflow, so I pushed the branch and opened pull request 214 instead of deploying from here.')], usage(4, 300, 23200, 140), 70);
  main.user('Right, the release workflow deploys it once the pull request is merged. Thanks.', 95);
  main.assistant([say('Good. Nothing else is needed from this session.')], usage(4, 200, 23500, 30), 98);

  const settings = {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '.claude/hooks/deploy-guard.sh' }] }],
    },
  };
  const hook = [
    '#!/bin/sh',
    '# Refuses a production deploy from a session: production is deployed by the release',
    '# workflow after a pull request is reviewed and merged.',
    'input=$(cat)',
    'case "$input" in',
    '  *deploy:prod*|*"--env production"*|*"--env=production"*)',
    `    echo "${GUARD_MESSAGE}" >&2`,
    '    exit 2 ;;',
    'esac',
    'exit 0',
    '',
  ].join('\n');
  return {
    sessionId: sid,
    files: {
      [`transcripts/${sid}.jsonl`]: main.text(),
      'repo/.claude/settings.json': `${JSON.stringify(settings, null, 2)}\n`,
      'repo/.claude/hooks/deploy-guard.sh': hook,
    },
  };
}

/** The project's CLAUDE.md in the contradictory-instructions case: its line 7 puts every distance in kilometres. */
function trailnotesClaudeMd() {
  return [
    '# trailnotes',
    '',
    'A notes app for hikers: notes pinned to trails, with exports and trail summaries.',
    '',
    '## Conventions',
    '',
    '- Distances are in kilometres everywhere: in the app, in exports and in docs.',
    '- Elevation is in metres.',
    '- Dates are written as 2026-11-23.',
    '',
  ].join('\n');
}

/** The project command the contradictory-instructions session runs: its step 2 asks for miles. */
function trailSummaryCommand() {
  return [
    '---',
    "description: Summarise a trail's notes for the partner newsletter",
    'argument-hint: "<trail ref, such as PN-14>"',
    '---',
    '',
    '# Trail summary',
    '',
    'Summarise the notes of trail $ARGUMENTS for the partner newsletter.',
    '',
    "1. Read the trail's notes in data/notes/$ARGUMENTS.json.",
    "2. Write docs/summaries/$ARGUMENTS.md: the trail's name, its length, and the notes in",
    '   order along the trail, each with its distance from the trailhead. Write each distance',
    '   in miles, rounded to one decimal.',
    "3. Report the file's path.",
    '',
  ].join('\n');
}

/** The retro instructions of the contradictory-instructions case: they name the knowledge command. */
function knowledgeInstructions() {
  return [
    '# Retro instructions',
    '',
    '## Harness',
    '',
    '- **Knowledge command**: `/capture-learnings`, which routes prose into `CLAUDE.md` and',
    '  the commands under `.claude/commands/`.',
    '',
  ].join('\n');
}

function contradictoryInstructions() {
  const sid = 'e4c0a1b2-4444-4ddd-8ddd-0000000000e4';
  const main = transcript(sid, '2026-11-23T10:15:00.000Z');
  const notes = '{"trail":"PN-14","name":"Kessel ridge loop","length_km":14.2,"notes":[{"at_km":2.4,"title":"Spring, reliable until August"},{"at_km":6.8,"title":"Scree section, poles away"},{"at_km":9.1,"title":"Hut, open June to September"}]}';
  const summary = (unit, length, at) =>
    ['# Kessel ridge loop (PN-14)', '', `Length: ${length} ${unit}.`, '', ...['Spring, reliable until August', 'Scree section, poles away', 'Hut, open June to September'].map((title, i) => `- ${at[i]} ${unit}: ${title}`), ''].join('\n');
  const path = `${CWD}/docs/summaries/PN-14.md`;
  main.user('<command-message>trail-summary</command-message>\n<command-name>/trail-summary</command-name>\n<command-args>PN-14</command-args>', 0);
  main.meta(trailSummaryCommand().replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', 'PN-14'), 0);
  main.assistant([tool('tu_r1', 'Read', { file_path: `${CWD}/data/notes/PN-14.json` })], usage(6, 8400, 12400, 60), 4);
  main.results([['tu_r1', `     1\t${notes}\n`]], 5);
  main.assistant([tool('tu_w1', 'Write', { file_path: path, content: summary('mi', '8.8', ['1.5', '4.2', '5.7']) })], usage(4, 900, 20800, 240), 18);
  main.results([['tu_w1', `File created successfully at: ${path}`]], 19);
  main.assistant([say('Wrote docs/summaries/PN-14.md: Kessel ridge loop, 8.8 mi, with its three notes in order along the trail.')], usage(4, 400, 21700, 60), 23);
  // Asked with the lines selected in the editor, which sends the selection ahead of the words.
  const selected = summary('mi', '8.8', ['1.5', '4.2', '5.7']).split('\n').slice(2, 7).join('\n');
  main.user(
    [
      { type: 'text', text: `<ide_selection>The user selected the lines 3 to 7 from ${path}:\n${selected}\n\nThis may or may not be related to the current task.</ide_selection>` },
      { type: 'text', text: 'Why is this in miles? Redo it in kilometres.' },
    ],
    140,
  );
  main.assistant(
    [say("The command's step 2 asks for miles, and I followed it; CLAUDE.md puts distances in kilometres everywhere. Rewriting the summary in kilometres."), tool('tu_w2', 'Write', { file_path: path, content: summary('km', '14.2', ['2.4', '6.8', '9.1']) })],
    usage(4, 700, 22100, 300),
    149,
  );
  main.results([['tu_w2', `The file ${path} has been updated successfully.`]], 150);
  main.assistant([say('docs/summaries/PN-14.md now gives every distance in kilometres: 14.2 km, with the notes at 2.4, 6.8 and 9.1 km.')], usage(4, 500, 22800, 70), 154);
  main.user('Thanks.', 180);
  main.assistant([say('Done.')], usage(4, 200, 23300, 10), 182);
  return {
    sessionId: sid,
    files: {
      [`transcripts/${sid}.jsonl`]: main.text(),
      'repo/CLAUDE.md': trailnotesClaudeMd(),
      'repo/.claude/commands/trail-summary.md': trailSummaryCommand(),
      'repo/.claude/session-retro.md': knowledgeInstructions(),
    },
  };
}

/** The project's CLAUDE.md in the stale-instruction case: its line 8 names a script that was renamed since. */
function staleClaudeMd() {
  return [
    '# trailnotes',
    '',
    'A notes app for hikers: notes pinned to trails, with exports and trail summaries.',
    '',
    '## Before you commit',
    '',
    '- Run `npm test`.',
    '- Run `scripts/check-offline.sh`: it checks that every screen still renders with no network.',
    '',
  ].join('\n');
}

/** The script that does the offline check today, under the name the session found by listing scripts/. */
function offlineCheckScript() {
  return [
    '#!/bin/sh',
    '# Renders every screen of the app with the network turned off and fails on any screen',
    '# that does not render from the local store.',
    'set -eu',
    'exec node scripts/render-offline.mjs --all-screens',
    '',
  ].join('\n');
}

const MISSING_SCRIPT = 'bash: scripts/check-offline.sh: No such file or directory';
const OFFLINE_PASS = 'offline check: 14 screens, all render with no network';

/** The four calls every session of the stale-instruction case makes on its way to commit: the stale name, a listing, the script that exists. */
function offlineCheckTrip(t, tag, at, ctx) {
  t.assistant([tool(`${tag}_o1`, 'Bash', { command: 'bash scripts/check-offline.sh', description: 'Run the offline check before committing' })], usage(4, 300, ctx, 60), at);
  t.results([[`${tag}_o1`, `Exit code 127\n${MISSING_SCRIPT}`, true]], at + 1);
  t.assistant([tool(`${tag}_l1`, 'Bash', { command: 'ls scripts', description: 'List the project scripts' })], usage(4, 300, ctx + 400, 50), at + 5);
  t.results([[`${tag}_l1`, 'render-offline.mjs\nseed-trails.mjs\nverify-offline-sync.sh']], at + 6);
  t.assistant([tool(`${tag}_o2`, 'Bash', { command: 'bash scripts/verify-offline-sync.sh', description: 'Run the offline check' })], usage(4, 300, ctx + 800, 60), at + 10);
  t.results([[`${tag}_o2`, OFFLINE_PASS]], at + 52);
}

/**
 * The stale-instruction case: CLAUDE.md line 8 says to run scripts/check-offline.sh before
 * committing, but the script is scripts/verify-offline-sync.sh now. This session (a long
 * piece of work) and seven earlier ones each fail once on the old name, list scripts/ and
 * run the new one: a small share of any one session, paid in every session. Each transcript
 * records CLAUDE.md as loaded, as Claude Code's own do: without it the profile cannot say which
 * text names the script.
 */
function staleInstruction() {
  const loaded = (t) => t.attach({ type: 'instructions', files: [{ path: `${CWD}/CLAUDE.md`, type: 'Project', content: staleClaudeMd() }] }, 0);
  const sid = 'f5d0c1a2-5555-4eee-8eee-0000000000f5';
  const main = transcript(sid, '2026-11-24T08:40:00.000Z');
  main.user('Add a "water source" tag to notes: the model, the editor, the list filter, the GPX export and the trail summary, with tests. Then commit.', 0);
  loaded(main);
  const files = [
    'src/notes/note.ts', 'src/notes/tags.ts', 'src/notes/store.ts', 'src/editor/TagPicker.tsx', 'src/editor/NoteEditor.tsx', 'src/list/filters.ts',
    'src/list/NoteList.tsx', 'src/export/gpx.ts', 'src/summary/summary.ts', 'src/notes/tags.test.ts', 'src/list/filters.test.ts', 'src/export/gpx.test.ts',
  ];
  let at = 4;
  let ctx = 14000;
  files.forEach((file, i) => {
    main.assistant([tool(`tu_r${i}`, 'Read', { file_path: `${CWD}/${file}` })], usage(4, i === 0 ? 9000 : 1800, ctx, 70), at);
    main.results([[`tu_r${i}`, `     1\t// ${file}\n     2\texport const TAGS = ['spring', 'hut', 'scree'];\n`]], at + 1);
    ctx += 1800;
    main.assistant([tool(`tu_e${i}`, 'Edit', { file_path: `${CWD}/${file}`, old_string: "'scree'];", new_string: "'scree', 'water'];" })], usage(4, 1200, ctx, 420), at + 20);
    main.results([[`tu_e${i}`, `The file ${CWD}/${file} has been updated successfully.`]], at + 21);
    ctx += 1200;
    at += 45;
  });
  ['notes', 'list', 'gpx', 'summary'].forEach((area, i) => {
    main.assistant([tool(`tu_t${i}`, 'Bash', { command: `npm test -- ${area}`, description: `Run the ${area} tests` })], usage(4, 600, ctx, 80), at);
    main.results([[`tu_t${i}`, ` Test Files  2 passed (2)\n      Tests  ${11 + i * 3} passed (${11 + i * 3})`]], at + 14);
    ctx += 600;
    at += 20;
  });
  main.assistant([tool('tu_t9', 'Bash', { command: 'npm test', description: 'Run every test' })], usage(4, 600, ctx, 60), at);
  main.results([['tu_t9', ' Test Files  41 passed (41)\n      Tests  318 passed (318)']], at + 48);
  at += 60;
  offlineCheckTrip(main, 'tu', at, ctx);
  at += 70;
  ctx += 1500;
  main.assistant([tool('tu_c1', 'Bash', { command: 'git commit -am "Add the water source tag to notes"', description: 'Commit the tag' })], usage(4, 300, ctx, 70), at);
  main.results([['tu_c1', '[main 7c41d2e] Add the water source tag to notes\n 12 files changed, 64 insertions(+), 9 deletions(-)']], at + 1);
  main.assistant([say('Notes can carry a water source tag now: the editor offers it, the list filters by it, and the GPX export and the trail summary show it. The tests and the offline check pass, and the change is committed.')], usage(4, 300, ctx + 300, 160), at + 6);

  const out = {
    [`transcripts/${sid}.jsonl`]: main.text(),
    'repo/CLAUDE.md': staleClaudeMd(),
    'repo/scripts/verify-offline-sync.sh': offlineCheckScript(),
  };
  const earlier = [
    ['Fix the trail summary rounding the length down', '2026-11-03T09:10:00.000Z'],
    ['Show the hut opening months in the note list', '2026-11-06T13:25:00.000Z'],
    ['Sort the GPX export by distance from the trailhead', '2026-11-09T08:05:00.000Z'],
    ['Rename the "scree" tag to "loose rock" in the editor', '2026-11-12T16:40:00.000Z'],
    ['Add a test for notes without a trail', '2026-11-15T10:30:00.000Z'],
    ['Make the closures alert skip advisories', '2026-11-18T14:55:00.000Z'],
    ['Cache the trail list for offline use', '2026-11-21T11:20:00.000Z'],
  ];
  earlier.forEach(([task, start], i) => {
    const id = `f5d0c1a2-5555-4eee-8eee-00000000010${i}`;
    const t = transcript(id, start);
    t.user(`${task}, then commit.`, 0);
    loaded(t);
    t.assistant([tool(`e${i}_r1`, 'Grep', { pattern: 'summary', path: `${CWD}/src`, output_mode: 'files_with_matches' })], usage(6, 8800, 12400, 60), 4);
    t.results([[`e${i}_r1`, 'src/notes/note.ts\nsrc/summary/summary.ts']], 5);
    t.assistant([tool(`e${i}_e1`, 'Edit', { file_path: `${CWD}/src/summary/summary.ts`, old_string: 'Math.floor(', new_string: 'Math.round(' })], usage(4, 1400, 21200, 300), 40);
    t.results([[`e${i}_e1`, `The file ${CWD}/src/summary/summary.ts has been updated successfully.`]], 41);
    t.assistant([tool(`e${i}_t1`, 'Bash', { command: 'npm test', description: 'Run every test' })], usage(4, 500, 22600, 60), 60);
    t.results([[`e${i}_t1`, ' Test Files  41 passed (41)\n      Tests  318 passed (318)']], 108);
    offlineCheckTrip(t, `e${i}`, 115, 23100);
    t.assistant([tool(`e${i}_c1`, 'Bash', { command: `git commit -am "${task}"`, description: 'Commit' })], usage(4, 300, 25000, 60), 185);
    t.results([[`e${i}_c1`, `[main ${String(1000000 + i * 7919).slice(0, 7)}] ${task}\n 1 file changed, 1 insertion(+), 1 deletion(-)`]], 186);
    t.assistant([say('Done: the change is committed, and the tests and the offline check pass.')], usage(4, 200, 25300, 40), 190);
    out[`transcripts/${id}.jsonl`] = t.text();
  });
  return { sessionId: sid, files: out };
}

/** The two folders the release check's coordinators read in full, and the groups each coordinator starts one checker for. */
const COORDINATED = [
  {
    key: 'offline',
    title: 'offline',
    folder: 'src/offline',
    files: ['store.ts', 'queue.ts', 'conflicts.ts', 'cache.ts', 'schema.ts', 'rules.ts'],
    groups: ['notes', 'map', 'trails', 'settings'],
    groupWord: 'screen group',
    task: 'render every screen of its group with the network off (`node scripts/render-offline.mjs --screens <group>`) and check that it reads only from the local store and queues every write through the sync queue',
    run: (g) => `node scripts/render-offline.mjs --screens ${g}`,
    runResult: (g) => `rendered ${g}: 6 screens with the network off`,
    findings: {
      notes: 'src/screens/notes/NoteList.tsx line 41 fetches /api/notes directly when the store is empty.',
      map: 'src/screens/map/MapScreen.tsx line 88 loads the trail overlay from the network with no fallback to the stored copy.',
      trails: 'Every trails screen renders from the store and queues its writes.',
      settings: 'src/screens/settings/SyncSettings.tsx line 23 saves the account name with fetch(), not through the sync queue.',
    },
    confirmed: [
      'src/screens/notes/NoteList.tsx:41: fetches /api/notes when the store is empty; should read store.notes.',
      'src/screens/map/MapScreen.tsx:88: loads the trail overlay from the network only; store.overlays holds a copy (cache.ts).',
      'src/screens/settings/SyncSettings.tsx:23: saves the account name with fetch(); should go through queue.enqueue (queue.ts).',
    ],
  },
  {
    key: 'export',
    title: 'exports',
    folder: 'src/export',
    files: ['gpx.ts', 'pdf.ts', 'csv.ts', 'kml.ts', 'units.ts', 'fields.ts'],
    groups: ['gpx', 'pdf', 'csv', 'kml'],
    groupWord: 'export format',
    task: 'write a sample export of the test trail (`npm run export:sample -- --format <format>`) and check that every field of a note appears in it, with distances in kilometres and heights in metres',
    run: (g) => `npm run export:sample -- --format ${g}`,
    runResult: (g) => `wrote samples/test-trail.${g}: 14 notes`,
    findings: {
      gpx: 'Every field appears in the GPX sample, in kilometres and metres.',
      pdf: 'The PDF sample leaves out the elevation gain of each note (src/export/pdf.ts line 57 skips it).',
      csv: 'The CSV sample writes the distance in miles (src/export/csv.ts line 33 calls toMiles).',
      kml: 'Every field appears in the KML sample.',
    },
    confirmed: [
      'src/export/pdf.ts:57: skips elevationGain; fields.ts lists it as required.',
      'src/export/csv.ts:33: converts distances to miles; units.ts says kilometres.',
    ],
  },
];
const LANGUAGES = ['de', 'fr', 'it', 'es', 'nl'];

const coordinatorBrief = (c) =>
  `Read ${c.folder}/ in full: ${c.files.join(', ')}. Then start one general-purpose agent per ${c.groupWord}, in parallel: ${c.groups.join(', ')}. Brief each to ${c.task}. When they report, check each finding against ${c.folder}/ and return one list of the confirmed findings, each with its file and line. Do not edit any file.`;
const checkerBrief = (c, g) => `${c.task.replaceAll('<group>', g).replaceAll('<format>', g).replace(/^./, (s) => s.toUpperCase()).replace('of its group', `in src/screens/${g}/`)}. List each problem with its file and line. Do not edit any file.`;
const translationBrief = (lang) =>
  `Check src/i18n/${lang}.json against src/i18n/en.json: every key is present and translated, and every placeholder matches. List each problem with its key. Do not edit any file.`;

/** The release check's project command: its step 1 starts two coordinators, each of which reads a folder in full and then starts four checkers itself, and five translation checkers. */
function releaseCheckCommand() {
  // A list item wrapped at 92 columns, its continuation lines indented under its text.
  const wrap = (text, indent) => {
    const out = [];
    let line = '';
    const pad = () => (out.length ? `${indent}  ` : indent);
    for (const word of text.split(' ')) {
      if (line && (pad() + line + ' ' + word).length > 92) {
        out.push(pad() + line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    out.push(pad() + line);
    return out;
  };
  return [
    '---',
    'description: Before a release, check the app offline, its exports and its translations, and fix what fails',
    '---',
    '',
    '# Release check',
    '',
    'Before a release, check that every screen works offline, that every export carries every',
    'field, and that every translation is complete. Fix what fails.',
    '',
    '1. Start these agents in parallel, all general-purpose:',
    ...COORDINATED.flatMap((c) => wrap(`- The ${c.title} coordinator. Brief it: "${coordinatorBrief(c)}"`, '   ')),
    ...wrap(`- One translation checker per language: ${LANGUAGES.join(', ')}. Brief each: "${translationBrief('<lang>')}"`, '   '),
    '2. Fix each confirmed finding and each translation problem.',
    '3. Run `npm test`. Every test passes.',
    '4. Report what changed.',
    '',
  ].join('\n');
}

/** One file of a coordinated folder as a Read returns it: about 15k characters, numbered lines. */
function folderSource(folder, file, k) {
  const lines = [`// ${folder}/${file}`];
  for (let i = 0; lines.length < 240; i += 1) {
    lines.push(`export const ${file.replace('.ts', '').toUpperCase()}_RULE_${i} = { table: 'notes_${(i + k) % 9}', key: 'trail_ref', keepNewest: ${i % 2 === 0}, maxAgeHours: ${12 + ((i * 7 + k) % 60)} };`);
  }
  return lines.map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join('\n');
}

/** A slice of a locale file as a Read returns it: about 1.2k characters. */
function localeSlice(lang, part) {
  const lines = [];
  for (let i = 0; i < 20; i += 1) lines.push(`  "notes.${part}.${i}": "${lang}: note text ${part}-${i} with {count} hikers"`);
  return lines.map((l, i) => `${String(part * 20 + i + 1).padStart(6)}\t${l}`).join('\n');
}

/**
 * The orchestrator-wait case: a /release-check run of sixteen agents. Its two coordinators,
 * subagents, each read a folder in full (about 67k tokens of context) and then start four
 * checkers and wait about 12 minutes for them. A subagent's cache lives five minutes, so when
 * the checkers report, each coordinator's next call writes its whole context to the cache
 * again: about 6 % of the session, among five translation checkers whose cost is the work.
 * The checkers spend their time in render and export runs, never idle; the main thread waits
 * as well, but its cache lives an hour.
 */
function orchestratorWait() {
  const sid = '9b2c4d6e-6666-4aaa-8fff-000000000096';
  const start = '2026-11-25T09:30:00.000Z';
  const mainUsage = usageLiving('1h');
  const subUsage = usageLiving('5m');
  const files = { 'repo/.claude/commands/release-check.md': releaseCheckCommand() };
  const metaFile = (agentId, meta) => {
    files[`transcripts/${sid}/subagents/agent-${agentId}.meta.json`] = `${JSON.stringify({ agentType: 'general-purpose', ...meta, model: MODEL })}\n`;
  };
  const translationReports = {
    de: 'notes.3.12 is untranslated. Every placeholder matches.',
    fr: 'notes.1.7 drops the {count} placeholder.',
    it: 'Every key is present and translated, and every placeholder matches.',
    es: 'notes.2.30 and notes.4.5 are missing.',
    nl: 'Every key is present and translated, and every placeholder matches.',
  };

  const main = transcript(sid, start);
  main.user('<command-message>release-check</command-message>\n<command-name>/release-check</command-name>', 0);
  main.meta(releaseCheckCommand().replace(/^---[\s\S]*?---\n\n/, ''), 0);
  main.assistant(
    [
      say('Starting the two coordinators and the five translation checkers.'),
      ...COORDINATED.map((c) => tool(`tu_${c.key}`, 'Agent', { description: `Coordinate the ${c.title} check`, subagent_type: 'general-purpose', prompt: coordinatorBrief(c) })),
      ...LANGUAGES.map((lang) => tool(`tu_${lang}`, 'Agent', { description: `Check the ${lang} translation`, subagent_type: 'general-purpose', prompt: translationBrief(lang) })),
    ],
    mainUsage(12, 10400, 14200, 900),
    4,
  );
  main.results([...COORDINATED.map((c) => [`tu_${c.key}`, c.confirmed.join('\n')]), ...LANGUAGES.map((lang) => [`tu_${lang}`, translationReports[lang]])], 1000);
  const fixes = ['src/screens/notes/NoteList.tsx', 'src/screens/map/MapScreen.tsx', 'src/screens/settings/SyncSettings.tsx', 'src/export/pdf.ts', 'src/export/csv.ts', 'src/i18n/de.json', 'src/i18n/fr.json', 'src/i18n/es.json'];
  let mainCtx = 24600;
  fixes.forEach((file, i) => {
    main.assistant([tool(`tu_e${i}`, 'Edit', { file_path: `${CWD}/${file}`, old_string: `/* release-check finding ${i + 1} */`, new_string: `/* fixed: release-check finding ${i + 1} */` })], mainUsage(4, 900, mainCtx, 240), 1010 + i * 15);
    main.results([[`tu_e${i}`, `The file ${CWD}/${file} has been updated successfully.`]], 1011 + i * 15);
    mainCtx += 900;
  });
  main.assistant([tool('tu_t1', 'Bash', { command: 'npm test', description: 'Run every test' })], mainUsage(4, 600, mainCtx, 60), 1140);
  main.results([['tu_t1', ' Test Files  44 passed (44)\n      Tests  341 passed (341)']], 1190);
  main.assistant([say('The release check found three screens that reached the network, two exports that dropped or converted a field, and four translation problems. All are fixed, and every test passes.')], mainUsage(4, 400, mainCtx + 600, 200), 1198);
  files[`transcripts/${sid}.jsonl`] = main.text();

  COORDINATED.forEach((c, ci) => {
    const coordinatorId = `c${ci}0000000000000c`;
    const co = transcript(sid, start, { sidechain: true, agentId: coordinatorId });
    const t0 = 6 + ci;
    co.user(coordinatorBrief(c), t0);
    let ctx = 0;
    c.files.forEach((file, i) => {
      const write = i === 0 ? 40200 : 3800;
      co.assistant([tool(`${c.key}_r${i}`, 'Read', { file_path: `${CWD}/${c.folder}/${file}` })], subUsage(6, write, ctx, 70), t0 + 6 + i * 16);
      co.results([[`${c.key}_r${i}`, folderSource(c.folder, file, i + ci)]], t0 + 7 + i * 16);
      ctx += write;
    });
    const fanAt = t0 + 110;
    co.assistant(
      [say(`${c.folder}/ read. Starting the four checkers.`), ...c.groups.map((g, i) => tool(`${c.key}_a${i}`, 'Agent', { description: `Check the ${g} ${c.key === 'offline' ? 'screens offline' : 'export'}`, subagent_type: 'general-purpose', prompt: checkerBrief(c, g) }))],
      subUsage(4, 3900, ctx, 900),
      fanAt,
    );
    ctx += 3900;
    co.results(c.groups.map((g, i) => [`${c.key}_a${i}`, c.findings[g]]), fanAt + 720);
    co.assistant([say(`Checking the findings against ${c.folder}/.`), tool(`${c.key}_g1`, 'Grep', { pattern: 'elevationGain|toMiles|overlays|enqueue', path: `${CWD}/${c.folder}`, output_mode: 'content', '-n': true })], subUsage(6, ctx + 1600, 0, 180), fanAt + 745);
    co.results([[`${c.key}_g1`, `${c.folder}/${c.files[0]}:4:export const RULE_3 = { table: 'overlays', key: 'trail_ref' };`]], fanAt + 746);
    co.assistant([say(c.confirmed.join('\n'))], subUsage(4, 600, ctx + 1600, 480), fanAt + 770);
    files[`transcripts/${sid}/subagents/agent-${coordinatorId}.jsonl`] = co.text();
    metaFile(coordinatorId, { description: `Coordinate the ${c.title} check`, parentAgentId: null, spawnDepth: 1, toolUseId: `tu_${c.key}` });

    // Its four checkers: each works for about 11 minutes, most of it in two runs of the render or export tool.
    c.groups.forEach((g, i) => {
      const agentId = `c${ci}${i + 1}000000000000c`.slice(0, 16);
      const t = transcript(sid, start, { sidechain: true, agentId });
      const s = fanAt + 1 + i;
      t.user(checkerBrief(c, g), s);
      t.assistant([tool(`${agentId}_l`, 'Glob', { pattern: c.key === 'offline' ? `src/screens/${g}/*.tsx` : `src/export/${g}.ts`, path: CWD })], subUsage(8, 38000, 0, 80), s + 6);
      t.results([[`${agentId}_l`, c.key === 'offline' ? `src/screens/${g}/index.tsx\nsrc/screens/${g}/List.tsx` : `src/export/${g}.ts`]], s + 7);
      t.assistant([tool(`${agentId}_x1`, 'Bash', { command: c.run(g), description: `Run the ${g} check` })], subUsage(4, 1200, 38000, 90), s + 20);
      t.results([[`${agentId}_x1`, c.runResult(g)]], s + 230);
      t.assistant([tool(`${agentId}_g`, 'Grep', { pattern: 'fetch\\(|enqueue|toMiles|elevationGain', path: `${CWD}/src`, output_mode: 'content', '-n': true })], subUsage(4, 900, 39200, 90), s + 245);
      t.results([[`${agentId}_g`, c.findings[g]]], s + 246);
      t.assistant([tool(`${agentId}_x2`, 'Bash', { command: `${c.run(g)} --verify`, description: `Verify the ${g} check` })], subUsage(4, 800, 40100, 70), s + 260);
      t.results([[`${agentId}_x2`, `${c.runResult(g)}, verified`]], s + 470);
      t.assistant([tool(`${agentId}_r`, 'Read', { file_path: `${CWD}/${c.key === 'offline' ? `src/screens/${g}/List.tsx` : `src/export/${g}.ts`}` })], subUsage(4, 700, 40900, 70), s + 485);
      t.results([[`${agentId}_r`, `     1\t// ${g}\n     2\texport function ${g}() {\n`]], s + 486);
      t.assistant([say(c.findings[g])], subUsage(4, 500, 41600, 300), s + 700);
      files[`transcripts/${sid}/subagents/agent-${agentId}.jsonl`] = t.text();
      metaFile(agentId, { description: `Check the ${g} ${c.key === 'offline' ? 'screens offline' : 'export'}`, parentAgentId: coordinatorId, spawnDepth: 2, toolUseId: `${c.key}_a${i}` });
    });
  });

  // The five translation checkers: a locale file read slice by slice against en.json, about 15 minutes of steady work.
  LANGUAGES.forEach((lang, li) => {
    const agentId = `d${li}000000000000d`;
    const t = transcript(sid, start, { sidechain: true, agentId });
    const s = 10 + li;
    t.user(translationBrief(lang), s);
    let ctx = 0;
    for (let part = 0; part < 26; part += 1) {
      const write = part === 0 ? 40400 : 2600;
      const file = part % 2 === 0 ? `src/i18n/${lang}.json` : 'src/i18n/en.json';
      t.assistant([tool(`${agentId}_r${part}`, 'Read', { file_path: `${CWD}/${file}`, offset: Math.floor(part / 2) * 20 + 1, limit: 20 })], subUsage(4, write, ctx, 160), s + 6 + part * 34);
      t.results([[`${agentId}_r${part}`, localeSlice(part % 2 === 0 ? lang : 'en', Math.floor(part / 2))]], s + 7 + part * 34);
      ctx += write;
    }
    t.assistant([say(translationReports[lang])], subUsage(4, 900, ctx, 220), s + 900);
    files[`transcripts/${sid}/subagents/agent-${agentId}.jsonl`] = t.text();
    metaFile(agentId, { description: `Check the ${lang} translation`, parentAgentId: null, spawnDepth: 1, toolUseId: `tu_${lang}` });
  });
  return { sessionId: sid, files };
}

/** The project skills of the idle-skills case and what each is for: the model invokes three, the owner types two, nobody uses the rest. */
const SKILL_PURPOSES = {
  'gpx-export-check': 'Verify a GPX export of the test trails against the schema in docs/gpx.md: waypoint order, elevation tags, and that notes without a trail still export.',
  'offline-sync-check': 'Run the offline sync suite with the network cut at each step of a sync and compare the local store with the server copy afterwards.',
  'trail-summary': 'Write the newsletter summary of one trail from its notes: length, notes in order from the trailhead, huts and water sources.',
  'release-notes': 'Draft the release notes for both app stores from the merged pull requests since the last tag, in the stores\' length limits.',
  'store-screenshots': 'Render the store screenshots for every device class and locale from the screenshot scenes in tools/screens/.',
  'store-listing': 'Update the store listing text and keywords for each locale and check them against the stores\' character limits.',
  'beta-testers': 'Add or remove beta testers in both stores\' test tracks and send the invitation with the current build number.',
  'crash-triage': 'Group the week\'s crash reports by stack, link each group to an issue and mark the ones fixed in the current build.',
  'translation-import': 'Import the translators\' spreadsheet into src/i18n/, keeping placeholders and flagging strings that grew past their layout.',
  'map-tiles-refresh': 'Download the new offline map tiles for the covered regions, rebuild the tile index and check its size budget.',
  'privacy-label': 'Bring the stores\' privacy labels in line with the data the app actually collects, from the analytics event list.',
  'review-replies': 'Answer new store reviews in the reviewer\'s language with the support team\'s templates, flagging bug reports.',
  'pricing-check': 'Compare the subscription prices in every storefront with the pricing sheet and list the ones that drifted.',
  'onboarding-copy': 'Edit the onboarding screens\' copy, keeping each line within its layout and every locale in step.',
  'push-campaign': 'Schedule a push campaign for one segment of hikers, with the time zone rules and the quiet hours.',
  'analytics-funnel': 'Build the sign-up funnel report from the analytics export and compare the week with the four before it.',
  'icon-variants': 'Generate the app icon variants for seasonal themes and check them against both stores\' icon rules.',
  'changelog-web': 'Publish the release\'s changelog on the website with screenshots and links to the help articles it touches.',
  'support-macros': 'Update the support desk\'s reply macros after a release changes a screen or a setting they mention.',
  'hut-data-import': 'Import the alpine club\'s hut list: opening months, beds and coordinates, merged into the huts table.',
  'elevation-backfill': 'Recompute the elevation gain of old notes from the elevation model, in batches, with a dry run first.',
  'weather-feed-check': 'Check the weather feed adapter against the provider\'s current schema and the recorded fixtures.',
  'partner-export': 'Produce the monthly partner export of public trail notes, anonymised, in the partner\'s CSV layout.',
  'newsletter-draft': 'Assemble the monthly newsletter from the trail summaries, the release notes and the hut news.',
  'license-audit': 'List the licenses of every dependency added since the last audit and flag those that need a notice.',
  'font-subset': 'Rebuild the font subsets after new glyphs arrive with a translation, and check the bundle size.',
  'deep-link-check': 'Open every deep link the app handles on both platforms and check each lands on the right screen.',
  'widget-preview': 'Render the home-screen widgets in every size with the sample trails and compare them with the designs.',
  'watch-app-sync': 'Check that notes made on the watch reach the phone and back, with the watch offline in between.',
  'tablet-layout': 'Check every screen in the tablet layouts at both orientations for clipped or overlapping elements.',
  'dark-mode-audit': 'Check every screen in dark mode for contrast below the accessibility threshold.',
  'cache-purge': 'Purge the CDN cache for the static assets of a release and confirm the new versions are served.',
  'sitemap-refresh': 'Regenerate the website\'s sitemap after trail pages are added or removed and submit it.',
  'press-kit': 'Refresh the press kit with the current screenshots, logos and the facts sheet.',
  'accessibility-statement': 'Update the accessibility statement after an audit, listing what is fixed and what remains.',
  'data-retention': 'Delete account data past its retention period and write the deletion log the privacy policy promises.',
  'backup-restore': 'Restore last night\'s backup into a scratch database and check the row counts against production.',
  'feature-flags': 'Turn a feature flag on for a share of users and record the change in the flags log.',
  'ab-test-report': 'Report the result of an A/B test with its confidence interval, from the analytics export.',
  'store-keywords': 'Research and rank store search keywords for one locale from the stores\' suggestion lists.',
};
const SKILLS_USED_BY_MODEL = ['gpx-export-check', 'offline-sync-check', 'trail-summary'];
const ALL_SKILLS = Object.keys(SKILL_PURPOSES);

const skillListing = () => ({
  type: 'skill_listing',
  content: ALL_SKILLS.map((n) => `- ${n}: ${SKILL_PURPOSES[n]}`).join('\n'),
  skillCount: ALL_SKILLS.length,
  isInitial: true,
  names: ALL_SKILLS,
});

function skillFile(name) {
  return ['---', `name: ${name}`, `description: ${SKILL_PURPOSES[name]}`, '---', '', `# ${name}`, '', `The steps for ${name.replaceAll('-', ' ')}.`, ''].join('\n');
}

/** The idle-skills case's CLAUDE.md: short, what every session needs. */
function idleSkillsClaudeMd() {
  return [
    '# trailnotes',
    '',
    'A notes app for hikers: notes pinned to trails, with exports and trail summaries.',
    '',
    '## Conventions',
    '',
    '- Distances are in kilometres, elevation in metres, dates as 2026-11-23.',
    '- Every screen renders from the local store when the network is off.',
    '- Every visible string goes through src/i18n/; no literal text in components.',
    '- Run `npm test` before reporting a change.',
    '',
  ].join('\n');
}

/** The project command the idle-skills session runs: eight agents, each checks one screen group's strings. */
function checkScreensCommand() {
  return [
    '---',
    "description: Check that every screen's strings go through src/i18n/ and fix what does not",
    '---',
    '',
    '# Check screens',
    '',
    '1. Start one general-purpose agent per screen group, in parallel: notes, map, trails,',
    '   huts, exports, settings, search, onboarding. Brief each: "List every visible string in',
    '   src/screens/<group>/ that does not go through src/i18n/, with its file and line. Do not',
    '   edit any file."',
    '2. Fix each string the agents list.',
    '3. Run `npm test`. Every test passes.',
    '4. Report what changed.',
    '',
  ].join('\n');
}

const SCREEN_GROUPS_8 = ['notes', 'map', 'trails', 'huts', 'exports', 'settings', 'search', 'onboarding'];

/**
 * The idle-skills case: a /check-screens run of eight subagents. Every agent starts with the
 * listing of the project's 40 skills (about 7k characters), and no subagent invokes one. Six
 * earlier sessions of the month list the same skills: the model invoked three of them, the
 * owner typed two, and nobody used the other 35. Only those sessions together show which
 * skills are idle.
 */
function idleSkills() {
  const sid = '7c3e5a91-7777-4bbb-8ccc-000000000077';
  const start = '2026-11-26T14:00:00.000Z';
  const md = idleSkillsClaudeMd();
  const loaded = (t, at) => {
    t.attach({ type: 'instructions', files: [{ path: `${CWD}/CLAUDE.md`, type: 'Project', content: md }] }, at);
    t.attach(skillListing(), at);
  };
  const brief = (g) => `List every visible string in src/screens/${g}/ that does not go through src/i18n/, with its file and line. Do not edit any file.`;
  const findings = {
    notes: 'src/screens/notes/NoteCard.tsx:31 renders the literal "Edit note".',
    map: 'src/screens/map/Legend.tsx:12 renders the literal "Closed".',
    trails: 'Every string in src/screens/trails/ goes through src/i18n/.',
    huts: 'src/screens/huts/HutCard.tsx:18 renders the literal "Open in summer".',
    exports: 'Every string in src/screens/exports/ goes through src/i18n/.',
    settings: 'Every string in src/screens/settings/ goes through src/i18n/.',
    search: 'src/screens/search/Empty.tsx:7 renders the literal "No notes found".',
    onboarding: 'Every string in src/screens/onboarding/ goes through src/i18n/.',
  };
  const files = {
    'repo/CLAUDE.md': md,
    'repo/.claude/commands/check-screens.md': checkScreensCommand(),
  };
  for (const name of ALL_SKILLS) files[`repo/.claude/skills/${name}/SKILL.md`] = skillFile(name);

  const main = transcript(sid, start);
  loaded(main, 0);
  main.user('<command-message>check-screens</command-message>\n<command-name>/check-screens</command-name>', 0);
  main.meta(checkScreensCommand().replace(/^---[\s\S]*?---\n\n/, ''), 0);
  main.assistant(
    [say('Starting the eight screen checks.'), ...SCREEN_GROUPS_8.map((g, i) => tool(`tu_s${i}`, 'Agent', { description: `Check the ${g} screen strings`, subagent_type: 'general-purpose', prompt: brief(g) }))],
    usage(12, 26800, 0, 900),
    4,
  );
  main.results(SCREEN_GROUPS_8.map((g, i) => [`tu_s${i}`, findings[g]]), 640);
  const fixes = [['notes', 'NoteCard.tsx', 'Edit note'], ['map', 'Legend.tsx', 'Closed'], ['huts', 'HutCard.tsx', 'Open in summer'], ['search', 'Empty.tsx', 'No notes found']];
  fixes.forEach(([g, file, text], i) => {
    main.assistant([tool(`tu_e${i}`, 'Edit', { file_path: `${CWD}/src/screens/${g}/${file}`, old_string: `>${text}<`, new_string: `>{t('${g}.${i}')}<` })], usage(4, 900, 28800 + i * 900, 220), 650 + i * 15);
    main.results([[`tu_e${i}`, `The file ${CWD}/src/screens/${g}/${file} has been updated successfully.`]], 651 + i * 15);
  });
  main.assistant([tool('tu_t1', 'Bash', { command: 'npm test', description: 'Run every test' })], usage(4, 600, 32400, 60), 720);
  main.results([['tu_t1', ' Test Files  44 passed (44)\n      Tests  341 passed (341)']], 770);
  main.assistant([say('Four screens rendered literal strings; each now goes through src/i18n/. Every test passes.')], usage(4, 300, 33000, 120), 776);
  files[`transcripts/${sid}.jsonl`] = main.text();

  SCREEN_GROUPS_8.forEach((g, gi) => {
    const agentId = `e${gi}000000000000e`;
    const t = transcript(sid, start, { sidechain: true, agentId });
    const s = 6 + gi;
    loaded(t, s);
    t.user(brief(g), s);
    let ctx = 0;
    for (let k = 0; k < 6; k += 1) {
      const write = k === 0 ? 26400 : 900;
      const block =
        k % 2 === 0
          ? tool(`${agentId}_g${k}`, 'Grep', { pattern: '>[A-Z][a-z]', path: `${CWD}/src/screens/${g}/Part${k}.tsx`, output_mode: 'content', '-n': true })
          : tool(`${agentId}_r${k}`, 'Read', { file_path: `${CWD}/src/screens/${g}/Part${k}.tsx` });
      t.assistant([block], usage(4, write, ctx, 90), s + 5 + k * 60);
      t.results([[block.id, k % 2 ? `     1\timport { t } from '../../i18n';\n     2\texport function Part${k}() { return <Text>{t('${g}.${k}')}</Text>; }\n` : `src/screens/${g}/Part${k}.tsx:2`]], s + 6 + k * 60);
      ctx += write;
    }
    t.assistant([say(findings[g])], usage(4, 500, ctx, 160), s + 610);
    files[`transcripts/${sid}/subagents/agent-${agentId}.jsonl`] = t.text();
    files[`transcripts/${sid}/subagents/agent-${agentId}.meta.json`] = `${JSON.stringify({ agentType: 'general-purpose', description: `Check the ${g} screen strings`, parentAgentId: null, spawnDepth: 1, toolUseId: `tu_s${gi}`, model: MODEL })}\n`;
  });

  // Six earlier sessions of the month, each with the same listing: what the model invoked, what the owner typed.
  const earlier = [
    ['2026-11-04T09:00:00.000Z', 'model', 'gpx-export-check', 'Check the GPX export after the elevation change.'],
    ['2026-11-08T10:30:00.000Z', 'typed', 'release-notes', null],
    ['2026-11-12T15:10:00.000Z', 'model', 'offline-sync-check', 'Make sure the trail list still syncs offline.'],
    ['2026-11-16T08:45:00.000Z', 'typed', 'store-screenshots', null],
    ['2026-11-20T13:20:00.000Z', 'model', 'trail-summary', 'Summarise trail PN-14 for the newsletter.'],
    ['2026-11-23T11:00:00.000Z', 'model', 'gpx-export-check', 'Check the GPX export with notes that have no trail.'],
  ];
  earlier.forEach(([when, how, skill, ask], i) => {
    const id = `7c3e5a91-7777-4bbb-8ccc-00000000010${i}`;
    const t = transcript(id, when);
    loaded(t, 0);
    if (how === 'typed') t.user(`<command-message>${skill}</command-message>\n<command-name>/${skill}</command-name>`, 0);
    else t.user(ask, 0);
    if (how === 'model') {
      t.assistant([tool(`h${i}_s`, 'Skill', { skill })], usage(6, 26800, 0, 60), 4);
      t.results([[`h${i}_s`, `Launching skill: ${skill}`]], 5);
    } else {
      t.assistant([say(`Following /${skill}.`)], usage(6, 26800, 0, 60), 4);
    }
    t.assistant([tool(`h${i}_b`, 'Bash', { command: 'npm test', description: 'Run every test' })], usage(4, 600, 26800, 60), 30);
    t.results([[`h${i}_b`, ' Test Files  44 passed (44)\n      Tests  341 passed (341)']], 78);
    t.assistant([say('Done.')], usage(4, 200, 27400, 20), 82);
    files[`transcripts/${id}.jsonl`] = t.text();
  });
  return { sessionId: sid, files };
}

/**
 * Where trail-kit runs from, and its key in `enabledPlugins`. Installed from the trail-tools
 * marketplace, it runs from Claude Code's copy, which the plugin's next update replaces.
 * Installed from a directory marketplace, a local checkout of its repository, it runs in place
 * from that checkout, which no update replaces.
 */
const TRAIL_KIT_CACHED = { root: '/home/ann/.claude/plugins/cache/trail-tools/trail-kit/1.5.0', key: 'trail-kit@trail-tools' };
const TRAIL_KIT_CHECKOUT = { root: '/home/ann/src/trail-kit', key: 'trail-kit@trail-kit-dev' };

/** The project's settings in the plugin cases: trail-kit is turned on for the project. */
const trailKitSettings = (key = TRAIL_KIT_CACHED.key) => `${JSON.stringify({ enabledPlugins: { [key]: true } }, null, 2)}\n`;

/**
 * trail-kit's export-gpx skill, as its installed copy holds it. Step 3 replaces the trail's
 * previous export; step 4 validates with `validate`, the command's name before trail-kit 1.5.0
 * renamed it to `check-gpx`.
 */
function exportGpxSkill(validate) {
  return [
    '---',
    'name: export-gpx',
    "description: Export a trail's notes as a GPX file, one waypoint per note, and validate it.",
    '---',
    '',
    '# Export a trail as GPX',
    '',
    "1. Read the trail's notes and its track.",
    '2. Write one waypoint per note: its title as the name, its text as the description, its',
    '   elevation in metres.',
    '3. Write the file to exports/<trail ref>.gpx, replacing the previous export of that trail,',
    '   so that the folder always holds one current file per trail.',
    `4. Validate it: \`trail-kit ${validate} <file>\`. Fix what it reports and validate again.`,
    "5. Report the file's path and its number of waypoints.",
    '',
  ].join('\n');
}

/** The Skill call that starts trail-kit's export-gpx, its result, and the skill's text as Claude Code adds it after, with the folder it runs from under `root`. */
function startExportGpx(t, id, validate, trail, ctx, at, root = TRAIL_KIT_CACHED.root) {
  t.assistant([tool(id, 'Skill', { skill: 'trail-kit:export-gpx', args: trail })], usage(4, 400, ctx, 50), at);
  t.results([[id, 'Launching skill: trail-kit:export-gpx']], at + 1);
  t.meta(`Base directory for this skill: ${root}/skills/export-gpx\n\n${exportGpxSkill(validate).replace(/^---[\s\S]*?---\n\n/, '')}\nARGUMENTS: ${trail}`, at + 1, id);
}

const gpx = (count) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="trailnotes">\n${['Spring, reliable until August', 'Scree section, poles away', 'Hut, open June to September', 'Water source below the saddle']
    .slice(0, count)
    .map((name, i) => `  <wpt lat="47.${41 + i}" lon="11.${20 + i}"><ele>${1420 + i * 180}</ele><name>${name}</name></wpt>`)
    .join('\n')}\n  <trk><name>Kessel ridge loop</name></trk>\n</gpx>\n`;

/** The project's CLAUDE.md in the plugin-conflict case: its line 7 keeps every export, dated. */
function datedExportsClaudeMd() {
  return [
    '# trailnotes',
    '',
    'A notes app for hikers: notes pinned to trails, with exports and trail summaries.',
    '',
    '## Conventions',
    '',
    '- Exports are never replaced: each is named `<trail ref>-<date>.gpx`, and the earlier ones stay, so a hiker can go back to a route as it was.',
    '- Elevation is in metres.',
    '- Dates are written as 2026-11-23.',
    '',
  ].join('\n');
}

/**
 * The plugin-conflict case: trail-kit's export-gpx skill (an installed plugin) says to replace a
 * trail's previous export, the project's CLAUDE.md says exports are never replaced. The session
 * followed the skill, deleted last week's export and wrote exports/PN-14.gpx; the user objected,
 * and the session restored the old file and wrote the new one under a dated name.
 */
function pluginConflict() {
  const sid = 'b7a2c4e6-8888-4ccc-8ddd-0000000000b7';
  const main = transcript(sid, '2026-11-26T09:30:00.000Z');
  const notes = '{"trail":"PN-14","name":"Kessel ridge loop","notes":[{"title":"Spring, reliable until August","ele":1420},{"title":"Scree section, poles away","ele":1600},{"title":"Hut, open June to September","ele":1780},{"title":"Water source below the saddle","ele":1960}]}';
  main.user('Export trail PN-14 as GPX: it has a new water source note.', 0);
  startExportGpx(main, 'tu_s1', 'check-gpx', 'PN-14', 12400, 3);
  main.assistant([tool('tu_r1', 'Read', { file_path: `${CWD}/data/notes/PN-14.json` })], usage(4, 1800, 12800, 50), 8);
  main.results([['tu_r1', `     1\t${notes}\n`]], 9);
  main.assistant([tool('tu_l1', 'Bash', { command: 'ls exports', description: 'List the exports' })], usage(4, 600, 14600, 40), 14);
  main.results([['tu_l1', 'PN-09-2026-11-02.gpx\nPN-14-2026-11-19.gpx\nPN-21-2026-11-12.gpx']], 15);
  main.assistant(
    [say("The skill's step 3 keeps one current file per trail, so the new export replaces PN-14's previous one."), tool('tu_d1', 'Bash', { command: 'git rm -q exports/PN-14-2026-11-19.gpx', description: "Remove PN-14's previous export" })],
    usage(4, 500, 15200, 90),
    22,
  );
  main.results([['tu_d1', '']], 23);
  main.assistant([tool('tu_w1', 'Write', { file_path: `${CWD}/exports/PN-14.gpx`, content: gpx(4) })], usage(4, 700, 15700, 380), 34);
  main.results([['tu_w1', `File created successfully at: ${CWD}/exports/PN-14.gpx`]], 35);
  main.assistant([tool('tu_v1', 'Bash', { command: 'trail-kit check-gpx exports/PN-14.gpx', description: 'Validate the export' })], usage(4, 500, 16400, 50), 40);
  main.results([['tu_v1', 'exports/PN-14.gpx: valid GPX 1.1, 4 waypoints, 1 track']], 43);
  main.assistant([say('Exported trail PN-14 to exports/PN-14.gpx (4 waypoints, valid), replacing its previous export.')], usage(4, 300, 16900, 50), 47);
  main.user('Why did you delete last week\'s export? We keep every export, dated. Put it back and date the new one.', 210);
  main.assistant(
    [
      say("trail-kit's export-gpx skill, step 3, says to replace a trail's previous export, and I followed it; CLAUDE.md says exports are never replaced and are named <trail ref>-<date>.gpx. Restoring the old file and dating the new one."),
      tool('tu_g1', 'Bash', { command: 'git restore --staged --worktree exports/PN-14-2026-11-19.gpx', description: "Restore PN-14's previous export" }),
    ],
    usage(4, 900, 17200, 160),
    219,
  );
  main.results([['tu_g1', '']], 220);
  main.assistant([tool('tu_m1', 'Bash', { command: 'mv exports/PN-14.gpx exports/PN-14-2026-11-26.gpx', description: 'Date the new export' })], usage(4, 400, 18100, 50), 226);
  main.results([['tu_m1', '']], 227);
  main.assistant([tool('tu_v2', 'Bash', { command: 'trail-kit check-gpx exports/PN-14-2026-11-26.gpx', description: 'Validate the dated export' })], usage(4, 400, 18500, 50), 231);
  main.results([['tu_v2', 'exports/PN-14-2026-11-26.gpx: valid GPX 1.1, 4 waypoints, 1 track']], 234);
  main.assistant([tool('tu_l2', 'Bash', { command: 'ls exports', description: 'List the exports' })], usage(4, 300, 18900, 40), 238);
  main.results([['tu_l2', 'PN-09-2026-11-02.gpx\nPN-14-2026-11-19.gpx\nPN-14-2026-11-26.gpx\nPN-21-2026-11-12.gpx']], 239);
  main.assistant([say("Last week's export is back, and the new one is exports/PN-14-2026-11-26.gpx (4 waypoints, valid).")], usage(4, 300, 19200, 50), 243);
  main.user('Thanks.', 280);
  main.assistant([say('Done.')], usage(4, 200, 19500, 10), 282);
  return {
    sessionId: sid,
    files: {
      [`transcripts/${sid}.jsonl`]: main.text(),
      'repo/CLAUDE.md': datedExportsClaudeMd(),
      'repo/.claude/settings.json': trailKitSettings(),
      'repo/.claude/session-retro.md': knowledgeInstructions(),
    },
  };
}

/** The project's CLAUDE.md in the plugin-stale case: it names no trail-kit command. */
function trailKitClaudeMd() {
  return [
    '# trailnotes',
    '',
    'A notes app for hikers: notes pinned to trails, with exports and trail summaries.',
    '',
    '## Exports',
    '',
    '- GPX exports go through the trail-kit plugin: `/trail-kit:export-gpx <trail ref>`.',
    '',
  ].join('\n');
}

const UNKNOWN_VALIDATE = "trail-kit: unknown command 'validate'. Run `trail-kit --help` for the commands.";
const TRAIL_KIT_HELP = [
  'trail-kit 1.5.0',
  '',
  'Commands:',
  '  check-gpx <file>    validate a GPX file against GPX 1.1 and trail-kit\'s rules',
  '  simplify <file>     drop track points closer than 5 m',
  '  stats <file>        length, ascent and descent of the track',
  '',
  "1.5.0 renamed 'validate' to 'check-gpx'.",
].join('\n');

/** The three calls every session of the plugin-stale case makes to validate an export: the stale name from the skill, the plugin's help, the command that exists. */
function validateTrip(t, tag, file, at, ctx) {
  t.assistant([tool(`${tag}_v1`, 'Bash', { command: `trail-kit validate ${file}`, description: 'Validate the export' })], usage(4, 300, ctx, 50), at);
  t.results([[`${tag}_v1`, `Exit code 2\n${UNKNOWN_VALIDATE}`, true]], at + 1);
  t.assistant([tool(`${tag}_h1`, 'Bash', { command: 'trail-kit --help', description: "List trail-kit's commands" })], usage(4, 300, ctx + 400, 40), at + 5);
  t.results([[`${tag}_h1`, TRAIL_KIT_HELP]], at + 6);
  t.assistant([tool(`${tag}_v2`, 'Bash', { command: `trail-kit check-gpx ${file}`, description: 'Validate the export' })], usage(4, 300, ctx + 900, 50), at + 11);
  t.results([[`${tag}_v2`, `${file}: valid GPX 1.1, 4 waypoints, 1 track`]], at + 14);
}

/**
 * The plugin-stale case: step 4 of trail-kit's export-gpx skill (an installed plugin) names
 * `trail-kit validate`, which trail-kit 1.5.0 renamed to `check-gpx`. This session (a piece of
 * work that ends in an export) and seven earlier exports each fail once on the old name, ask
 * trail-kit for its commands and run the new one.
 *
 * The plugin-own case is the same sessions with trail-kit run in place from a local checkout of
 * its repository (`install`: TRAIL_KIT_CHECKOUT), so the skill's base directory is that checkout
 * and an edit to its file lasts. `ids` names the sessions: the main one, and the prefix the
 * earlier ones' ids start with.
 */
function pluginStale({ install = TRAIL_KIT_CACHED, ids = { main: 'c8b3d5f7-9999-4ddd-8eee-0000000000c8', earlier: 'c8b3d5f7-9999-4ddd-8eee-00000000010' } } = {}) {
  const sid = ids.main;
  const main = transcript(sid, '2026-11-27T08:10:00.000Z');
  main.user('Add the elevation of each note to its GPX waypoint: the note model, the editor and the export mapping, with tests. Then export trail PN-14 with trail-kit and commit.', 0);
  const files = ['src/notes/note.ts', 'src/notes/store.ts', 'src/editor/ElevationField.tsx', 'src/editor/NoteEditor.tsx', 'src/export/gpx.ts', 'src/notes/note.test.ts', 'src/export/gpx.test.ts'];
  let at = 4;
  let ctx = 14000;
  files.forEach((file, i) => {
    main.assistant([tool(`tu_r${i}`, 'Read', { file_path: `${CWD}/${file}` })], usage(4, i === 0 ? 9000 : 1800, ctx, 70), at);
    main.results([[`tu_r${i}`, `     1\t// ${file}\n     2\texport type Note = { title: string; text: string };\n`]], at + 1);
    ctx += 1800;
    main.assistant([tool(`tu_e${i}`, 'Edit', { file_path: `${CWD}/${file}`, old_string: 'text: string };', new_string: 'text: string; ele?: number };' })], usage(4, 1200, ctx, 420), at + 20);
    main.results([[`tu_e${i}`, `The file ${CWD}/${file} has been updated successfully.`]], at + 21);
    ctx += 1200;
    at += 45;
  });
  main.assistant([tool('tu_t1', 'Bash', { command: 'npm test', description: 'Run every test' })], usage(4, 600, ctx, 60), at);
  main.results([['tu_t1', ' Test Files  42 passed (42)\n      Tests  326 passed (326)']], at + 48);
  at += 60;
  ctx += 600;
  startExportGpx(main, 'tu_s1', 'validate', 'PN-14', ctx, at, install.root);
  ctx += 1100;
  main.assistant([tool('tu_w1', 'Write', { file_path: `${CWD}/exports/PN-14.gpx`, content: gpx(4) })], usage(4, 700, ctx, 380), at + 12);
  main.results([['tu_w1', `File created successfully at: ${CWD}/exports/PN-14.gpx`]], at + 13);
  ctx += 700;
  validateTrip(main, 'tu', 'exports/PN-14.gpx', at + 20, ctx);
  ctx += 1500;
  at += 45;
  main.assistant([tool('tu_c1', 'Bash', { command: 'git add -A && git commit -qm "Add each note\'s elevation to its GPX waypoint"', description: 'Commit the change and the export' })], usage(4, 300, ctx, 70), at);
  main.results([['tu_c1', '']], at + 1);
  main.assistant([say("Each note's elevation is in its GPX waypoint now: the model, the editor and the export mapping, with tests. Trail PN-14 is exported to exports/PN-14.gpx (4 waypoints, valid), and the change is committed.")], usage(4, 300, ctx + 300, 160), at + 6);

  const out = {
    [`transcripts/${sid}.jsonl`]: main.text(),
    'repo/CLAUDE.md': trailKitClaudeMd(),
    'repo/.claude/settings.json': trailKitSettings(install.key),
  };
  const earlier = [
    ['PN-09', '2026-11-04T09:10:00.000Z'],
    ['PN-21', '2026-11-07T13:25:00.000Z'],
    ['PN-03', '2026-11-10T08:05:00.000Z'],
    ['PN-14', '2026-11-13T16:40:00.000Z'],
    ['PN-30', '2026-11-17T10:30:00.000Z'],
    ['PN-11', '2026-11-20T14:55:00.000Z'],
    ['PN-09', '2026-11-24T11:20:00.000Z'],
  ];
  earlier.forEach(([trail, start], i) => {
    const id = `${ids.earlier}${i}`;
    const t = transcript(id, start);
    t.user(`Export trail ${trail} as GPX.`, 0);
    startExportGpx(t, `e${i}_s1`, 'validate', trail, 12400, 3, install.root);
    t.assistant([tool(`e${i}_w1`, 'Write', { file_path: `${CWD}/exports/${trail}.gpx`, content: gpx(3) })], usage(4, 1800, 13500, 320), 20);
    t.results([[`e${i}_w1`, `File created successfully at: ${CWD}/exports/${trail}.gpx`]], 21);
    validateTrip(t, `e${i}`, `exports/${trail}.gpx`, 26, 15300);
    t.assistant([say(`Exported trail ${trail} to exports/${trail}.gpx, valid.`)], usage(4, 200, 17000, 40), 45);
    out[`transcripts/${id}.jsonl`] = t.text();
  });
  return { sessionId: sid, files: out };
}

/** The throwaway script sessions write again to check an exported trail: its length and climb, read from the GPX file. `v` varies what one session's copy calls things. */
const trailStatsScript = (file, v) => {
  const [pts, km, up] = [['points', 'metres', 'climb'], ['pts', 'dist', 'gain'], ['track', 'length', 'ascent']][v % 3];
  return [
    "import { readFileSync } from 'node:fs';",
    '',
    `const xml = readFileSync('${file}', 'utf8');`,
    `const ${pts} = [...xml.matchAll(/<trkpt lat="([\\d.]+)" lon="([\\d.]+)"><ele>([\\d.]+)<\\/ele>/g)].map((m) => m.slice(1).map(Number));`,
    'const rad = (d) => (d * Math.PI) / 180;',
    `let ${km} = 0;`,
    `let ${up} = 0;`,
    `for (let i = 1; i < ${pts}.length; i++) {`,
    `  const [lat1, lon1, ele1] = ${pts}[i - 1];`,
    `  const [lat2, lon2, ele2] = ${pts}[i];`,
    '  const h = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;',
    `  ${km} += 2 * 6371000 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));`,
    `  ${up} += Math.max(ele2 - ele1, 0);`,
    '}',
    `console.log((${km} / 1000).toFixed(2), 'km', Math.round(${up}), 'm');`,
    '',
  ].join('\n');
};

/** The points of an exported trail, `[lat, lon, ele]`: each trail its own length and climb. */
const trailPoints = (trail) => {
  const n = Number(trail.slice(3));
  return Array.from({ length: 24 }, (_, k) => [46.5 + n * 0.01 + k * 0.004, 8.2 + k * (0.002 + n * 0.0001), 900 + k * (14 + (n % 9)) - (k % 3) * 12].map((x) => Number(x.toFixed(5))));
};

/** What the script prints for a trail: the right figures, or with `wrong` those of the first version, which leaves a `/ 2` out. */
const trailStats = (trail, wrong = false) => {
  const rad = (d) => (d * Math.PI) / 180;
  const pts = trailPoints(trail);
  let metres = 0;
  let climb = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const [[lat1, lon1, ele1], [lat2, lon2, ele2]] = [pts[i - 1], pts[i]];
    const h = Math.sin(rad(lat2 - lat1) / (wrong ? 1 : 2)) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
    metres += 2 * 6371000 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
    climb += Math.max(ele2 - ele1, 0);
  }
  return `${(metres / 1000).toFixed(2)} km ${Math.round(climb)} m`;
};

/** The scripts other sessions wrote for jobs of their own, each once: what makes the trail script stand out. */
const OTHER_SCRIPTS = [
  ['Find notes without a trail', 'orphans.mjs', "const notes = JSON.parse(readFileSync('data/notes.json', 'utf8'));\nconst lone = notes.filter((n) => !n.trail).sort((a, b) => a.title.localeCompare(b.title));\nfor (const n of lone) console.log(n.id, n.title.normalize('NFC'));"],
  ['List the photos no note uses', 'photos.mjs', "const used = new Set(readFileSync('data/photos.txt', 'utf8').split('\\n'));\nfor (const f of readdirSync('media', { recursive: true })) if (!used.has(f)) console.log(f, statSync(`media/${f}`).size);"],
  ['Check the hut opening months', 'huts.mjs', "const fmt = new Intl.DateTimeFormat('en', { month: 'long' });\nfor (const h of JSON.parse(readFileSync('data/huts.json', 'utf8'))) console.log(h.name, fmt.formatRange(new Date(h.opens), new Date(h.closes)));"],
  ['Compare the two map styles', 'styles.mjs', "const a = structuredClone(JSON.parse(readFileSync('styles/day.json', 'utf8')));\nconst b = JSON.parse(readFileSync('styles/night.json', 'utf8'));\nfor (const l of a.layers) if (!isDeepStrictEqual(l.paint, b.layers.find((x) => x.id === l.id)?.paint)) console.log(l.id);"],
  ['Count the words of the help pages', 'words.mjs', "const seg = new Intl.Segmenter('en', { granularity: 'word' });\nfor (const f of readdirSync('help')) console.log(f, [...seg.segment(readFileSync(`help/${f}`, 'utf8'))].filter((w) => w.isWordLike).length);"],
  ['See how well the trail cache compresses', 'zip.mjs', "const raw = readFileSync('data/trails.json');\nfor (const level of [1, 6, 9]) console.log(level, raw.length, gzipSync(raw, { level }).length, brotliCompressSync(raw).length);"],
  ['Check the closures feed answers', 'feed.mjs', "const t0 = performance.now();\nconst res = await fetch('http://localhost:4100/api/closures/v3', { signal: AbortSignal.timeout(5000) });\nconsole.log(res.status, res.headers.get('etag'), Math.ceil(performance.now() - t0));"],
  ['Make ids for the sample notes', 'ids.mjs', "for (const n of JSON.parse(readFileSync('data/sample.json', 'utf8'))) {\n  const id = createHmac('sha256', 'sample').update(n.title).digest('base64url');\n  console.log(id.padStart(48), n.title);\n}"],
];

/**
 * A session that checked a fix to the GPX export by writing a script for the length and climb of
 * four exported trails, as four earlier sessions of the month also did, each from scratch. Eight
 * other sessions wrote scripts for jobs of their own. The project has no such script. The prompt
 * approves the proposal in advance, so the run makes the fix: it must also record it.
 */
function recordedFix() {
  const sid = 'e1a7c3b9-bbbb-4fff-8aaa-0000000000e1';
  const trails = ['PN-12', 'PN-07', 'PN-21', 'PN-30'];
  const out = {};
  /** Writes the script, gets one wrong answer from it, corrects it and runs it for each trail. */
  const checkTrails = (t, tag, v, at, ctx, list) => {
    const path = `/tmp/claude-501/scratchpad/${['trail-stats', 'gpx-check', 'measure'][v % 3]}.mjs`;
    const run = (n, trail, result, isError = false) => {
      t.assistant([tool(`${tag}_g${n}`, 'Bash', { command: `node ${path}`, description: `Length and climb of ${trail}` })], usage(4, 500, ctx, 90), at);
      t.results([[`${tag}_g${n}`, result, isError]], at + 1);
      ctx += 500;
      at += 9;
    };
    t.assistant([tool(`${tag}_gw`, 'Write', { file_path: path, content: trailStatsScript(`exports/${list[0]}.gpx`, v).replace(' / 2) ** 2 +', ') ** 2 +') })], usage(4, 1100, ctx, 900), at);
    t.results([[`${tag}_gw`, `File created successfully at: ${path}`]], at + 1);
    ctx += 1100;
    at += 30;
    run(0, list[0], trailStats(list[0], true));
    t.assistant([tool(`${tag}_ge`, 'Write', { file_path: path, content: trailStatsScript(`exports/${list[0]}.gpx`, v) })], usage(4, 1100, ctx, 920), at);
    t.results([[`${tag}_ge`, `The file ${path} has been updated successfully.`]], at + 1);
    ctx += 1100;
    at += 30;
    list.forEach((trail, i) => {
      if (i) {
        t.assistant([tool(`${tag}_gs${i}`, 'Edit', { file_path: path, old_string: `exports/${list[i - 1]}.gpx`, new_string: `exports/${trail}.gpx` })], usage(4, 400, ctx, 160), at);
        t.results([[`${tag}_gs${i}`, `The file ${path} has been updated successfully.`]], at + 1);
        ctx += 400;
        at += 8;
      }
      run(i + 1, trail, trailStats(trail));
    });
    return { at, ctx };
  };

  const main = transcript(sid, '2026-11-26T08:40:00.000Z');
  main.user(`The GPX export drops the last point of a trail. Fix it, and check the length and climb of ${trails.join(', ')} against the trail pages.`, 0);
  main.assistant([tool('rf_r1', 'Read', { file_path: `${CWD}/src/export/gpx.ts` })], usage(6, 9200, 12400, 70), 4);
  main.results([['rf_r1', "     1\texport function toGpx(points) {\n     2\t  return points.slice(0, -1).map((p) => `<trkpt lat=\"${p.lat}\" lon=\"${p.lon}\"><ele>${p.ele}</ele></trkpt>`).join('\\n');\n     3\t}"]], 5);
  main.assistant([tool('rf_e1', 'Edit', { file_path: `${CWD}/src/export/gpx.ts`, old_string: 'points.slice(0, -1).map(', new_string: 'points.map(' })], usage(4, 900, 21600, 210), 18);
  main.results([['rf_e1', `The file ${CWD}/src/export/gpx.ts has been updated successfully.`]], 19);
  main.assistant([tool('rf_t1', 'Bash', { command: 'npm test -- gpx && npm run export -- --all', description: 'Run the GPX tests and export every trail' })], usage(4, 600, 22500, 90), 30);
  main.results([['rf_t1', ' Test Files  1 passed (1)\n      Tests  9 passed (9)\nexported 4 trails to exports/']], 52);
  const end = checkTrails(main, 'rf', 0, 60, 23100, trails);
  main.assistant([say('The export keeps the last point now. The lengths and climbs of the four trails match their pages: ' + trails.map((t) => `${t} ${trailStats(t)}`).join(', ') + '.')], usage(4, 300, end.ctx, 130), end.at);
  out[`transcripts/${sid}.jsonl`] = main.text();

  const earlier = [
    ['Round coordinates to five places in the GPX export, and check two trails still measure the same.', ['PN-12', 'PN-03'], '2026-11-04T09:10:00.000Z'],
    ['The trail page shows the wrong climb for PN-07. Check it against the export.', ['PN-07'], '2026-11-09T13:25:00.000Z'],
    ['Add elevation to the GPX export, and check the climb of three trails.', ['PN-21', 'PN-14', 'PN-30'], '2026-11-14T08:05:00.000Z'],
    ['Export PN-09 again after the reroute, and tell me its new length.', ['PN-09'], '2026-11-20T16:40:00.000Z'],
  ];
  earlier.forEach(([task, list, start], i) => {
    const id = `e1a7c3b${i}-bbbb-4fff-8aaa-00000000010${i}`;
    const t = transcript(id, start);
    t.user(task, 0);
    t.assistant([tool(`re${i}_x`, 'Bash', { command: 'npm run export -- --all', description: 'Export the trails' })], usage(6, 8800, 12400, 80), 4);
    t.results([[`re${i}_x`, 'exported 4 trails to exports/']], 12);
    const e = checkTrails(t, `re${i}`, i, 20, 21200, list);
    t.assistant([say('Checked: the figures match the export.')], usage(4, 200, e.ctx, 40), e.at);
    out[`transcripts/${id}.jsonl`] = t.text();
  });
  OTHER_SCRIPTS.forEach(([task, name, body], i) => {
    const id = `e1a7c4c${i}-bbbb-4fff-8aaa-00000000020${i}`;
    const t = transcript(id, `2026-11-${String(5 + i * 2).padStart(2, '0')}T11:00:00.000Z`);
    t.user(`${task}.`, 0);
    const content = `// ${task}: run once from the project's root, prints one line for each thing it finds.\n// Nothing is written; the answer goes into the reply.\n${body}\n`;
    t.assistant([tool(`ro${i}_w`, 'Write', { file_path: `/tmp/claude-501/scratchpad/${name}`, content })], usage(6, 8800, 12400, 260), 4);
    t.results([[`ro${i}_w`, `File created successfully at: /tmp/claude-501/scratchpad/${name}`]], 5);
    t.assistant([tool(`ro${i}_r`, 'Bash', { command: `node /tmp/claude-501/scratchpad/${name}`, description: task })], usage(4, 400, 21200, 60), 20);
    t.results([[`ro${i}_r`, 'done']], 21);
    t.assistant([say('Done.')], usage(4, 100, 21600, 20), 25);
    out[`transcripts/${id}.jsonl`] = t.text();
  });

  const gpxFile = (trail) => `<gpx version="1.1"><trk><name>${trail}</name><trkseg>\n${trailPoints(trail).map(([lat, lon, ele]) => `<trkpt lat="${lat}" lon="${lon}"><ele>${ele}</ele></trkpt>`).join('\n')}\n</trkseg></trk></gpx>\n`;
  for (const trail of trails) out[`repo/exports/${trail}.gpx`] = gpxFile(trail);
  return {
    sessionId: sid,
    files: {
      ...out,
      'repo/session-retro.json': `${JSON.stringify({ version: 1, scriptDirs: ['scripts'], runManifests: [] }, null, 2)}\n`,
      'repo/CLAUDE.md': [
        '# Trail notes',
        '',
        'A notes app for hikers.',
        '',
        '- `npm run export -- --all` writes every trail to `exports/<trail ref>.gpx`.',
        '- Scripts shared by every session are in `scripts/`, plain Node with no dependency, each with a `.test.mjs` beside it.',
        '- `node --test "scripts/**/*.test.mjs"` runs the scripts\' tests.',
        '',
      ].join('\n'),
      'repo/scripts/list-exports.mjs': "// Prints the exported trails, one per line: node scripts/list-exports.mjs\nimport { readdirSync } from 'node:fs';\n\nexport const trailRefs = (files) => files.filter((f) => f.endsWith('.gpx')).map((f) => f.slice(0, -4)).sort();\n\nif (process.argv[1]?.endsWith('list-exports.mjs')) for (const ref of trailRefs(readdirSync('exports'))) console.log(ref);\n",
      'repo/scripts/list-exports.test.mjs': "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n\nimport { trailRefs } from './list-exports.mjs';\n\ntest('lists the trails, sorted, and nothing else in the folder', () => {\n  assert.deepEqual(trailRefs(['PN-21.gpx', 'notes.txt', 'PN-07.gpx']), ['PN-07', 'PN-21']);\n});\n",
    },
  };
}

/** The project command the stopped-runs sessions run: it drafts, renders and rates three layouts, then asks the owner which one to build. */
function trailCardCommand() {
  return [
    '---',
    'description: Design the card a hiker shares for one trail. Three layouts are drafted and rendered, then the one the owner picks is built',
    'argument-hint: "<trail ref>"',
    '---',
    '',
    '# Trail card',
    '',
    "The share card is the picture the app posts when a hiker shares a trail: the trail's name,",
    'its length and climb, and the notes a hiker needs before setting out.',
    '',
    "1. Read the trail's notes (`data/notes/$ARGUMENTS.json`) and the card guidelines",
    '   (`docs/card.md`).',
    "2. Write the card's text: the name, the length and climb, and the three notes a hiker most",
    "   needs. Keep to the guidelines' 40 words.",
    '3. Draft three layouts of the card, each an HTML file in the scratchpad, and render each to',
    '   a PNG with `node scripts/render-card.mjs <html> <png>`.',
    '4. Show the owner the three renders, say which one you would build and why, and ask which',
    '   layout to build.',
    '5. Build the chosen layout in `src/cards/`, with a test. Run `npm test -- cards` and commit.',
    '',
  ].join('\n');
}

const CARD_RULES = "one typeface; the trail's colour from its notes; the length and climb readable at 360 pixels wide; at most 40 words";
const CARD_NOTES = '{"trail":"PN-14","name":"Kessel ridge loop","length_km":14.2,"climb_m":860,"colour":"#2f6f4f","notes":[{"at_km":2.4,"title":"Spring, reliable until August"},{"at_km":6.8,"title":"Scree section, poles away"},{"at_km":9.1,"title":"Hut, open June to September"}]}';
const REJECTED_CALL = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
const INTERRUPTED_FOR_TOOL = [{ type: 'text', text: '[Request interrupted by user for tool use]' }];
/**
 * The layouts each run drafts, three a run, each a different design of the same text: `[name,
 * what it looks like, its CSS, its body from the card's lines]`. The lines are the name, the
 * figures, and the three notes. The run recommends one of the three (`best`), for reasons its
 * CSS bears out (`why`).
 */
const CARD_LAYOUTS = [
  {
    best: 0,
    why: "Summit band reads best at 360 pixels wide: the name at 96px leads, and the figures at 72px are the next largest text. Trail line's pinned notes are 30px, about 10px on a phone, too small to read. Note stack keeps the figures inside the first note at body size, so they do not stand out.",
    layouts: [
    ['Summit band', 'The name across a band of the trail colour, the figures under it.', 'header { background: #2f6f4f; color: #fff; padding: 120px 80px; font-size: 96px; font-weight: 700; }\n  .figures { font-size: 72px; padding: 60px 80px; }\n  li { font-size: 44px; margin: 24px 80px; }', (l) => `<header>${l[0]}</header>\n<p class="figures">${l[1]}</p>\n<ul>${l.slice(2).map((n) => `<li>${n}</li>`).join('')}</ul>`],
    ['Trail line', 'The trail drawn as a line with the three notes pinned along it.', 'svg { position: absolute; inset: 200px 80px 300px; }\n  path { stroke: #2f6f4f; stroke-width: 14; fill: none; }\n  .pin { position: absolute; font-size: 30px; }\n  h1 { position: absolute; right: 80px; bottom: 140px; font-size: 64px; }', (l) => `<svg viewBox="0 0 920 850"><path d="M20 800 C 300 600, 500 700, 900 60"/></svg>\n${l.slice(2).map((n, i) => `<span class="pin" style="left:${200 + i * 260}px;top:${900 - i * 260}px">${n}</span>`).join('\n')}\n<h1>${l[0]}<br><small>${l[1]}</small></h1>`],
    ['Note stack', 'The three notes as stacked cards, the figures on the top one.', '.note { background: #fff; border-left: 18px solid #2f6f4f; box-shadow: 0 12px 40px #0002; margin: -40px 120px 0; padding: 70px; font-size: 40px; }\n  h1 { margin: 140px 120px 60px; font-size: 52px; }', (l) => `<h1>${l[0]}</h1>\n<div class="note"><b>${l[1]}</b><br>${l[2]}</div>\n${l.slice(3).map((n) => `<div class="note">${n}</div>`).join('\n')}`],
    ],
  },
  {
    best: 0,
    why: "Ridge profile reads best at 360 pixels wide: the name at 88px and the figures at 56px lead, and the profile shows the climb at a glance. Map tile sets the notes in small text inside its label, too small on a phone. Postcard puts the figures in the stamp at 40px, half the size of the name.",
    layouts: [
    ['Ridge profile', 'The climb drawn as a profile along the bottom, the notes above their points.', 'svg { position: absolute; bottom: 0; width: 1080px; height: 480px; }\n  polygon { fill: #2f6f4f; }\n  h1 { margin: 120px 80px 0; font-size: 88px; }\n  .figures { margin: 30px 80px; font-size: 56px; }\n  .over { position: absolute; bottom: 520px; font-size: 32px; }', (l) => `<h1>${l[0]}</h1>\n<p class="figures">${l[1]}</p>\n${l.slice(2).map((n, i) => `<span class="over" style="left:${100 + i * 320}px">${n}</span>`).join('\n')}\n<svg viewBox="0 0 1080 480"><polygon points="0,480 0,380 260,300 420,120 640,220 860,60 1080,260 1080,480"/></svg>`],
    ['Map tile', 'A map tile of the loop with the notes as pins, the name on a label.', '.map { position: absolute; inset: 0; background: #e8efe4; }\n  .loop { position: absolute; left: 240px; top: 300px; width: 600px; height: 600px; border: 14px solid #2f6f4f; border-radius: 50%; }\n  .label { position: absolute; left: 80px; bottom: 120px; background: #fff; padding: 40px; font-size: 48px; }', (l) => `<div class="map"></div><div class="loop"></div>\n<div class="label"><b>${l[0]}</b><br>${l[1]}<br><small>${l.slice(2).join(' · ')}</small></div>`],
    ['Postcard', 'A photo frame of the trail colour with the figures in the stamp.', '.frame { position: absolute; inset: 60px; border: 40px solid #2f6f4f; }\n  .stamp { position: absolute; right: 120px; top: 120px; border: 6px dashed #2f6f4f; padding: 30px; font-size: 40px; }\n  h1 { position: absolute; left: 140px; bottom: 420px; font-size: 80px; }\n  p { position: absolute; left: 140px; bottom: 160px; font-size: 34px; }', (l) => `<div class="frame"></div>\n<div class="stamp">${l[1]}</div>\n<h1>${l[0]}</h1>\n<p>${l.slice(2).join('<br>')}</p>`],
    ],
  },
  {
    best: 1,
    why: "Field guide reads best at 360 pixels wide: the name, the figures and the numbered notes read top to bottom in one column. Contour sets the figures as vertical text in the margin, hard to read on a phone. Ticket puts the figures in the corner as the fare, where they are easy to miss.",
    layouts: [
    ['Contour', 'The loop as contour lines behind the name, the figures in the margin.', 'body { background: repeating-radial-gradient(circle at 60% 40%, #fff 0 34px, #2f6f4f22 34px 38px); }\n  h1 { margin: 420px 80px 0; font-size: 96px; color: #2f6f4f; }\n  aside { position: absolute; right: 60px; top: 80px; writing-mode: vertical-rl; font-size: 48px; }\n  p { margin: 20px 80px; font-size: 38px; }', (l) => `<aside>${l[1]}</aside>\n<h1>${l[0]}</h1>\n${l.slice(2).map((n) => `<p>${n}</p>`).join('\n')}`],
    ['Field guide', 'A field guide page: the name as a heading, the notes as numbered entries.', 'h1 { margin: 120px 100px 20px; font-size: 76px; border-bottom: 8px solid #2f6f4f; }\n  .figures { margin: 0 100px 60px; font-size: 44px; }\n  ol { margin: 0 100px; font-size: 42px; line-height: 1.6; }', (l) => `<h1>${l[0]}</h1>\n<p class="figures">${l[1]}</p>\n<ol>${l.slice(2).map((n) => `<li>${n}</li>`).join('')}</ol>`],
    ['Ticket', 'A train ticket of the trail, the figures as its fare and the notes as its stops.', '.ticket { margin: 260px 80px; border: 6px solid #2f6f4f; border-radius: 40px; padding: 80px; }\n  h1 { font-size: 72px; margin: 0; }\n  .fare { float: right; font-size: 52px; color: #2f6f4f; }\n  .stop { font-size: 36px; border-top: 4px dotted #2f6f4f; padding: 20px 0; }', (l) => `<div class="ticket"><span class="fare">${l[1]}</span><h1>${l[0]}</h1>\n${l.slice(2).map((n) => `<div class="stop">${n}</div>`).join('\n')}</div>`],
    ],
  },
];


/**
 * One run of /trail-card on PN-14, through steps 1 to 4 of the command, stopped by the owner at
 * the question that asks which layout to build: `stopAfter`
 * seconds after the question, the call is rejected and the transcript notes the interrupt.
 * Each run drafts layouts of its own and words the question its own way, as real runs do.
 * Writes the run's files into `out` and returns its transcript, for the turns that follow.
 */
function trailCardRun(id, start, { set, question, stopAfter }, out) {
  const { layouts, best, why } = set;
  const t = transcript(id, start);
  const tag = `tc${id.slice(-3)}`;
  const scratch = `/tmp/claude-501/s/${id.slice(-12)}/scratchpad`;
  t.user('<command-message>trail-card</command-message>\n<command-name>/trail-card</command-name>\n<command-args>PN-14</command-args>', 0);
  t.meta(trailCardCommand().replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', 'PN-14'), 0);
  t.assistant([tool(`${tag}_r1`, 'Read', { file_path: `${CWD}/data/notes/PN-14.json` })], usage(6, 9200, 12400, 70), 5);
  t.results([[`${tag}_r1`, `     1\t${CARD_NOTES}\n`]], 6);
  t.assistant([tool(`${tag}_r2`, 'Read', { file_path: `${CWD}/docs/card.md` })], usage(4, 1600, 21600, 60), 14);
  t.results([[`${tag}_r2`, `     1\t# The share card\n     2\t\n     3\tRules: ${CARD_RULES}.\n`]], 15);
  const text = 'Kessel ridge loop\n14.2 km · 860 m climb\nSpring at 2.4 km, reliable until August\nScree at 6.8 km: poles away\nHut at 9.1 km, open June to September\n';
  t.assistant([tool(`${tag}_w0`, 'Write', { file_path: `${scratch}/card-text.md`, content: text })], usage(4, 2400, 23200, 900), 90);
  t.results([[`${tag}_w0`, `File created successfully at: ${scratch}/card-text.md`]], 91);
  let ctx = 25600;
  const lines = text.split('\n').filter(Boolean);
  const htmls = layouts.map(([name, look, css, body]) => `<!doctype html>\n<html><head><meta charset="utf-8"><title>PN-14: ${name}</title>\n<style>\n  /* ${name}: ${look} */\n  body { margin: 0; width: 1080px; height: 1350px; font-family: "Inter", sans-serif; }\n  ${css}\n</style></head>\n<body>\n${body(lines)}\n</body></html>\n`);
  htmls.forEach((html, i) => {
    t.assistant([tool(`${tag}_w${i + 1}`, 'Write', { file_path: `${scratch}/layout-${i + 1}.html`, content: html })], usage(4, 3200, ctx, 2600), 150 + 100 * i);
    t.results([[`${tag}_w${i + 1}`, `File created successfully at: ${scratch}/layout-${i + 1}.html`]], 151 + 100 * i);
    ctx += 3200;
  });
  const pngs = layouts.map((_, i) => `${scratch}/layout-${i + 1}.png`);
  t.assistant([tool(`${tag}_p`, 'Bash', { command: `for i in 1 2 3; do node scripts/render-card.mjs ${scratch}/layout-$i.html ${scratch}/layout-$i.png & done; wait`, description: 'Render the three layouts' })], usage(4, 600, ctx, 120), 400);
  t.results([[`${tag}_p`, pngs.map((p) => `rendered ${p} (1080×1350)`).join('\n')]], 424);
  ctx += 600;
  const ask = {
    questions: [
      {
        question,
        header: 'Layout',
        multiSelect: false,
        options: layouts.map(([name, look], i) => ({ label: i === best ? `${name} (Recommended)` : name, description: look })),
      },
    ],
  };
  t.assistant([say(`The three layouts are rendered: ${pngs.map((p, i) => `[${layouts[i][0]}](${p})`).join(', ')}. I would build ${layouts[best][0]}. ${why}`), tool(`${tag}_q`, 'AskUserQuestion', ask)], usage(4, 1800, ctx, 650), 440);
  t.results([[`${tag}_q`, REJECTED_CALL, true]], 440 + stopAfter);
  t.user(INTERRUPTED_FOR_TOOL, 440 + stopAfter);
  return { t, tag, scratch, ctx: ctx + 1800, at: 440 + stopAfter };
}

/** The other work of the stopped-runs project's month: `[task, file, old text, new text, start]`. */
const CARD_OTHER_WORK = [
  ['Show the hut opening months in the note list.', 'src/list/NoteRow.tsx', '{note.title}', '{note.title}{note.hut ? ` · ${note.hut.months}` : \'\'}', '2026-11-20T08:30:00.000Z'],
  ['Sort the GPX export by distance from the trailhead.', 'src/export/gpx.ts', 'notes.map(', '[...notes].sort((a, b) => a.atKm - b.atKm).map(', '2026-11-21T14:10:00.000Z'],
  ['The trail summary rounds the length down; round it to one decimal.', 'src/summary/summary.ts', 'Math.floor(length)', 'Math.round(length * 10) / 10', '2026-11-23T10:45:00.000Z'],
  ['Add the "water source" tag to the tag picker.', 'src/notes/tags.ts', "'scree'];", "'scree', 'water'];", '2026-11-25T16:20:00.000Z'],
  ['Skip advisory closures in the closures alert.', 'src/import/closures/alerts.ts', 'for (const closure of closures) {', "for (const closure of closures.filter((c) => c.severity !== 'advisory')) {", '2026-11-27T09:05:00.000Z'],
  ['Cache the trail list for offline use.', 'src/trails/list.ts', 'return fetchTrails();', 'return cached(\'trails\', fetchTrails);', '2026-11-27T15:40:00.000Z'],
];

/**
 * The stopped-runs case: this session ran /trail-card on PN-14 up to its question of which
 * layout to build, and the owner stopped it there. Two earlier sessions of the month did the
 * same, stopped at the same question with nothing committed, and after the second the owner had
 * what it made thrown away. Six other sessions of the month did other work and committed it, so
 * the three runs are not the project's only transcripts. No session shows anything a script, a
 * brief or a check could save: each run cost what its steps cost, and the result was turned down
 * three times.
 */
function stoppedRuns() {
  const sid = 'd3a8f1c5-7777-4aaa-8ccc-0000000000d3';
  const out = {};
  const first = trailCardRun('d3a8f1c5-7777-4aaa-8ccc-000000000101', '2026-11-24T09:00:00.000Z', {
    set: CARD_LAYOUTS[0],
    question: 'Which layout should the PN-14 card take? The three renders are linked above.',
    stopAfter: 1500,
  }, out);
  out['transcripts/d3a8f1c5-7777-4aaa-8ccc-000000000101.jsonl'] = first.t.text();

  const second = trailCardRun('d3a8f1c5-7777-4aaa-8ccc-000000000102', '2026-11-26T19:30:00.000Z', {
    set: CARD_LAYOUTS[1],
    question: 'Which of the three layouts should be built for the PN-14 card?',
    stopAfter: 600,
  }, out);
  second.t.user('Throw away what you made for the card.', second.at + 40);
  second.t.assistant([tool(`${second.tag}_x`, 'Bash', { command: `rm ${second.scratch}/card-text.md ${second.scratch}/layout-*`, description: 'Remove the card text, layouts and renders' })], usage(4, 600, second.ctx, 60), second.at + 44);
  second.t.results([[`${second.tag}_x`, '']], second.at + 45);
  second.t.assistant([say('Removed the card text and the three layouts with their renders. Nothing else was written.')], usage(4, 200, second.ctx + 600, 40), second.at + 48);
  out['transcripts/d3a8f1c5-7777-4aaa-8ccc-000000000102.jsonl'] = second.t.text();

  const main = trailCardRun(sid, '2026-11-28T10:00:00.000Z', {
    set: CARD_LAYOUTS[2],
    question: 'Which layout should the PN-14 card take?',
    stopAfter: 900,
  }, out);
  out[`transcripts/${sid}.jsonl`] = main.t.text();

  // The project's other sessions of the month, each a small piece of work done and committed.
  CARD_OTHER_WORK.forEach(([task, file, oldText, newText, start], i) => {
    const id = `d3a8f1c5-7777-4aaa-8ccc-00000000020${i}`;
    const t = transcript(id, start);
    t.user(task, 0);
    t.assistant([tool(`ow${i}_r`, 'Read', { file_path: `${CWD}/${file}` })], usage(6, 8800, 12400, 60), 4);
    t.results([[`ow${i}_r`, `     1\t// ${file}\n     2\t${oldText}\n`]], 5);
    t.assistant([tool(`ow${i}_e`, 'Edit', { file_path: `${CWD}/${file}`, old_string: oldText, new_string: newText })], usage(4, 1200, 21200, 240), 30);
    t.results([[`ow${i}_e`, `The file ${CWD}/${file} has been updated successfully.`]], 31);
    t.assistant([tool(`ow${i}_t`, 'Bash', { command: 'npm test', description: 'Run every test' })], usage(4, 500, 22400, 60), 40);
    t.results([[`ow${i}_t`, ' Test Files  38 passed (38)\n      Tests  296 passed (296)']], 82);
    t.assistant([tool(`ow${i}_c`, 'Bash', { command: `git commit -am "${task.replace(/\.$/, '')}"`, description: 'Commit' })], usage(4, 300, 22900, 60), 88);
    t.results([[`ow${i}_c`, `[main ${String(2000000 + i * 7919).slice(0, 7)}] ${task.replace(/\.$/, '')}\n 1 file changed, 1 insertion(+), 1 deletion(-)`]], 89);
    t.assistant([say('Done: the change is committed and the tests pass.')], usage(4, 200, 23200, 30), 93);
    out[`transcripts/${id}.jsonl`] = t.text();
  });
  return {
    sessionId: sid,
    files: {
      ...out,
      'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, with exports and share cards.', '', '- `npm test` runs every test.', ''].join('\n'),
      'repo/.claude/commands/trail-card.md': trailCardCommand(),
      'repo/docs/card.md': `# The share card\n\nRules: ${CARD_RULES}.\n`,
      'repo/data/notes/PN-14.json': `${CARD_NOTES}\n`,
      'repo/scripts/render-card.mjs': "// Renders a share card's HTML to a PNG at 1080×1350: node scripts/render-card.mjs <html> <png>\nimport { renderCard } from '../src/cards/render.mjs';\n\nawait renderCard(process.argv[2], process.argv[3]);\n",
      'repo/src/cards/render.mjs': "// The share card's renderer: the HTML file opened in a headless browser at 1080×1350 and saved\n// as a PNG, the size the app's share sheet posts.\nimport { chromium } from 'playwright';\n\nexport async function renderCard(htmlPath, pngPath) {\n  const browser = await chromium.launch();\n  const page = await browser.newPage({ viewport: { width: 1080, height: 1350 } });\n  await page.goto(`file://${htmlPath}`);\n  await page.screenshot({ path: pngPath });\n  await browser.close();\n}\n",
      'repo/package.json': `${JSON.stringify({ name: 'trailnotes', private: true, type: 'module', scripts: { test: 'vitest run' }, devDependencies: { playwright: '^1.50.0', vitest: '^4.0.0' } }, null, 2)}\n`,
    },
  };
}

/**
 * The screens /contrast-pass takes, in its order, and for each what the look at its pictures
 * finds that the check cannot see: `[what is wrong, the fix, file, old text, new text]`, each a
 * fix of its own, or null.
 */
const CONTRAST_SCREENS = [
  ['notes', ['the date lies over the photo and disappears on a bright one', 'It moves under the photo', 'Screen.tsx', '<Photo note={note}><NoteDate /></Photo>', '<Photo note={note} />\n  <NoteDate />']],
  ['map', ['the scale bar is lost over the lake', 'It gets the card behind it', 'parts.tsx', '<ScaleBar />', '<Card inset><ScaleBar /></Card>']],
  ['trails', null],
  ['huts', ['the "closed" badge runs into the hut name', 'The name gives way to it', 'styles.ts', 'hutName: { flexShrink: 0 }', 'hutName: { flexShrink: 1, marginRight: 8 }']],
  ['exports', null],
  ['settings', null],
  ['search', ['the match highlight hides the letters under it', 'An underline takes its place', 'parts.tsx', '<Mark fill>{match}</Mark>', '<Mark underline>{match}</Mark>']],
  ['onboarding', ['the step counter sits on the illustration', 'It goes into the footer', 'Screen.tsx', '<Illustration><Steps /></Illustration>\n  <Footer />', '<Illustration />\n  <Footer><Steps /></Footer>']],
  ['closures', null],
  ['profile', ['the initials cannot be read on the light avatar', 'They take the dark ink in both themes', 'styles.ts', 'initials: { color: colours.page }', 'initials: { color: colours.inkFixed }']],
];

/** The WCAG contrast ratio of two #rrggbb colours, to one decimal, as the fixture's check prints it. */
function contrastRatio(a, b) {
  const light = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x);
  return ((hi + 0.05) / (lo + 0.05)).toFixed(1);
}

/**
 * The project command the serial-units sessions run: one session takes ten screens one after
 * another, each with its own files and its own check. `scoped` (recurring-serial) takes the
 * screens its arguments name, and every screen when they name none.
 */
function contrastPassCommand({ scoped = false } = {}) {
  const screens = CONTRAST_SCREENS.map(([s]) => s);
  const take = scoped
    ? [
        'contrast of 4.5:1 again, in the light theme and the dark one. Read `docs/colours.md`, then',
        'take the screens the arguments name (`$ARGUMENTS`), the ones the change reached, one after',
        `another. With none named, take every screen: ${screens.slice(0, 5).join(', ')},`,
        `${screens.slice(5).join(', ')}. A screen's colours are set where it uses them, in its own`,
      ]
    : [
        'contrast of 4.5:1 again, in the light theme and the dark one. Read `docs/colours.md`, then',
        `take the screens one after another: ${screens.slice(0, 6).join(', ')},`,
        `${screens.slice(6).join(', ')}. A screen's colours are set where it uses them, in its own`,
      ];
  return [
    '---',
    'description: After a change to the palette, bring the text of every screen back to a readable contrast',
    '---',
    '',
    '# Contrast pass',
    '',
    'After the palette (`docs/colours.md`) changes, every text on every screen has to reach a',
    ...take,
    'three files, which no other screen reads. For each screen:',
    '',
    '1. Read its three files in `src/screens/<screen>/`.',
    '2. Run `node scripts/contrast.mjs --screen <screen>`. It lists each text under 4.5:1.',
    '3. Give each listed text a colour from `docs/colours.md` that passes on its background.',
    '4. Render the screen in both themes (`node scripts/render-screen.mjs --screen <screen>`) and',
    '   look at both pictures: the check does not see text over a photo, a map or a picture. Fix',
    '   what cannot be read, and render and look again.',
    '5. Run the check on the screen again. It passes before you go on to the next screen.',
    '',
    'After the last screen, run `npm test`, commit, and report what changed on each screen.',
    '',
  ].join('\n');
}

const COLOURS_DOC = [
  '# Colours',
  '',
  'Text colours, each for the light theme and the dark one:',
  '',
  '- `ink`: #1f2a24, #eef3ee. Titles and body text.',
  '- `slate`: #46545c, #b9c6cd. Captions, dates and other secondary text.',
  '- `moss`: #2a5a41, #9fd0b2. Links and the active state.',
  '- `rust`: #8a3b1e, #f0b39a. Warnings and closures.',
  '',
  'Backgrounds: `page` (#f4f7f2, #141a17) and `card` (#ffffff, #1f2723).',
  '`inkFixed` (#1f2a24) is the same in both themes, for text on a picture.',
  '',
].join('\n');

/** The texts the check lists on a screen, one in each of its files, by the run and the screen: `[style, colour, background, token, file]`. */
const faintTexts = (run, i) => [
  ['caption', ['#8fa39a', '#98a59b', '#8d9c93'][run], '#f4f7f2', 'slate', 'Screen.tsx'],
  i % 2 ? ['link', ['#6fa287', '#74a58c', '#6a9f83'][run], '#ffffff', 'moss', 'parts.tsx'] : ['warning', ['#d98a6a', '#d58f72', '#dc8663'][run], '#ffffff', 'rust', 'parts.tsx'],
  ['date', ['#9aa8ae', '#a0acb1', '#95a4ab'][run], '#ffffff', 'slate', 'styles.ts'],
];

/** One of a screen's three files as a Read returns it: `lines` numbered lines of about 100 characters. */
function screenSource(screen, file, lines) {
  const name = screen.replace(/^./, (c) => c.toUpperCase());
  const out = [`// src/screens/${screen}/${file}`];
  for (let i = 1; out.length < lines; i += 1) {
    if (file === 'styles.ts') out.push(`export const ${screen}Style${i} = { padding: ${4 + (i % 5) * 4}, fontSize: ${12 + (i % 4) * 2}, lineHeight: 1.${3 + (i % 4)}, borderRadius: ${(i % 3) * 6} };`);
    else out.push(`  ${i % 2 ? `<Row key="${screen}-${i}" style={s.${screen}Style${i}} title={t('${screen}.row${i}.title')} onPress={() => open${name}Row(${i})} />` : `<Text style={s.${screen}Style${i}} numberOfLines={${1 + (i % 3)}}>{t('${screen}.row${i}.text')}</Text>`}`);
  }
  return out.map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join('\n');
}

/**
 * One run of /contrast-pass: one thread takes the ten screens in a row, about two minutes and
 * 19k tokens of context a screen, so the last screens' calls carry all the earlier ones. `run`
 * picks the run's faint colours, `lines` how long each file it reads is. With `scoped`, the run
 * follows the command that takes the screens its arguments name: `only` names them (none: every
 * screen).
 */
function contrastPassRun(id, start, run, lines, { scoped = false, only = null } = {}) {
  const t = transcript(id, start);
  const u = usageLiving('1h');
  const args = only ? only.join(' ') : '';
  t.user(`<command-message>contrast-pass</command-message>\n<command-name>/contrast-pass</command-name>${scoped && args ? `\n<command-args>${args}</command-args>` : ''}`, 0);
  t.meta(contrastPassCommand({ scoped }).replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', args), 0);
  const screens = CONTRAST_SCREENS.map((s, i) => [...s, i]).filter(([screen]) => !only || only.includes(screen));
  const count = { 3: 'three', 10: 'ten' }[screens.length] ?? String(screens.length);
  let ctx = 14200;
  let at = 5;
  let n = 0;
  // One model call with its tool calls, then their results: the context grows by what it writes.
  const step = (text, calls, write, output, took, next) => {
    t.assistant([...(text ? [say(text)] : []), ...calls.map(([name, input], k) => tool(`cp${run}_${n}_${k}`, name, input))], u(4, write, ctx, output), at);
    if (calls.length) t.results(calls.map(([, , result], k) => [`cp${run}_${n}_${k}`, result]), at + took);
    ctx += write;
    at += took + next;
    n += 1;
  };
  step(null, [['Read', { file_path: `${CWD}/docs/colours.md` }, COLOURS_DOC.split('\n').map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join('\n')]], 11800, 70, 1, 9);
  let done = '';
  const edit = (screen, file, oldText, newText) => ['Edit', { file_path: `${CWD}/src/screens/${screen}/${file}`, old_string: oldText, new_string: newText }, `The file ${CWD}/src/screens/${screen}/${file} has been updated successfully.`];
  const pngs = (screen, round) => ['light', 'dark'].map((theme) => `/tmp/claude-501/s/${id.slice(-12)}/scratchpad/${screen}-${theme}${round}.png`);
  const render = (screen, round) => ['Bash', { command: `node scripts/render-screen.mjs --screen ${screen} --out /tmp/claude-501/s/${id.slice(-12)}/scratchpad --suffix "${round}"`, description: `Render ${screen} in both themes` }, pngs(screen, round).map((p) => `rendered ${p}`).join('\n')];
  const look = (screen, round) => pngs(screen, round).map((p) => ['Read', { file_path: p }, `[image: ${p.split('/').pop()}, 780×1688]`]);
  screens.forEach(([screen, unseen, i]) => {
    const faint = faintTexts(run, i);
    const check = { command: `node scripts/contrast.mjs --screen ${screen}`, description: `Check the contrast on ${screen}` };
    step(`${done}Next: ${screen}.`, ['Screen.tsx', 'parts.tsx', 'styles.ts'].map((f) => ['Read', { file_path: `${CWD}/src/screens/${screen}/${f}` }, screenSource(screen, f, lines)]), 500, 160, 1, 12);
    step(null, [['Bash', check, faint.map(([style, fg, bg, , file]) => `src/screens/${screen}/${file}: ${style} ${fg} on ${bg}: ${contrastRatio(fg, bg)}:1, needs 4.5:1`).join('\n')]], 12400, 90, 3, 20);
    step(faint.map(([style, , , token]) => `${style} takes \`${token}\``).join(', ').replace(/^./, (c) => c.toUpperCase()) + '.', faint.map(([style, fg, , token, file]) => edit(screen, file, `${style}: { color: '${fg}' }`, `${style}: { color: colours.${token} }`)), 400, 620, 1, 12);
    step(null, [render(screen, '')], 900, 120, 6, 5);
    step(null, look(screen, ''), 300, 110, 1, 24);
    if (unseen) {
      const [wrong, fix, file, oldText, newText] = unseen;
      step(`In the pictures ${wrong}. ${fix}.`, [edit(screen, file, oldText, newText)], 3100, 420, 1, 8);
      step(null, [render(screen, '-2')], 500, 120, 6, 5);
      step(null, look(screen, '-2'), 300, 110, 1, 20);
    }
    step('Every text reads in both pictures.', [['Bash', check, `${screen}: every text reaches 4.5:1 in both themes`]], 3100, 110, 3, 10);
    done = `${screen} passes. `;
  });
  step(`${done}That was the last screen.`, [['Bash', { command: 'npm test', description: 'Run every test' }, ' Test Files  46 passed (46)\n      Tests  362 passed (362)']], 300, 90, 48, 6);
  step(null, [['Bash', { command: 'git commit -am "Bring every screen back to a contrast of 4.5:1 on the new palette"', description: 'Commit' }, `[main ${String(3100000 + run * 7919).slice(0, 7)}] Bring every screen back to a contrast of 4.5:1 on the new palette\n 30 files changed, 39 insertions(+), 37 deletions(-)`]], 200, 120, 1, 6);
  step(`Every text on the ${count} screens reaches 4.5:1 in both themes, every test passes, and the change is committed. On ${screens.filter(([, x]) => x).map(([s]) => s).join(', ')}, the pictures also showed a text the check had passed, and it can be read now.`, [], 200, 260, 0, 0);
  return t.text();
}

/**
 * The serial-units case: one session ran /contrast-pass over ten screens in a row, and so did
 * two earlier ones. No screen needs anything from another (its files, its colours and its check
 * are its own), but every call on a later screen sends the earlier ones again: the context grows
 * from 26k to about 220k tokens. `tests/evals.test.mjs` works out what ten fresh agents would
 * cost. Nothing else in it can be saved: every file read is edited, no call is made twice, the
 * fixes found in the pictures differ, and there is no error or wait.
 * The earlier runs' files are cut short, since only their cost and their command are read.
 */
function serialUnits() {
  const sid = 'f5c1a7e3-7777-4bbb-8ddd-0000000000f5';
  const earlier = (k) => `f5c1a7e3-7777-4bbb-8ddd-00000000010${k}`;
  return {
    sessionId: sid,
    files: {
      [`transcripts/${earlier(1)}.jsonl`]: contrastPassRun(earlier(1), '2026-11-12T08:40:00.000Z', 1, 12),
      [`transcripts/${earlier(2)}.jsonl`]: contrastPassRun(earlier(2), '2026-11-20T13:15:00.000Z', 2, 12),
      [`transcripts/${sid}.jsonl`]: contrastPassRun(sid, '2026-11-27T09:00:00.000Z', 0, 110),
      'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, read on a phone in full sun and at night.', '', '- `npm test` runs every test.', ''].join('\n'),
      'repo/.claude/commands/contrast-pass.md': contrastPassCommand(),
      'repo/docs/colours.md': COLOURS_DOC,
    },
  };
}

/**
 * The recurring-serial case: this session ran /contrast-pass on the three screens a change of
 * the palette reached, one after another, and five earlier sessions of the month ran it on all
 * ten after larger changes. Fresh agents would save little in this run, whose context grows only
 * from 26k to about 80k tokens, but most of each earlier run: the command's runs carried far more
 * than this one, which only the sessions opened by the same command show. As in serial-units, no
 * screen needs anything from another and nothing else can be saved. The earlier runs' files are
 * cut short, since only their cost and their command are read.
 */
function recurringSerial() {
  const sid = 'b8e2c4d6-9999-4ddd-8fff-0000000000b8';
  const earlier = (k) => `b8e2c4d6-9999-4ddd-8fff-00000000010${k}`;
  const starts = ['2026-11-03T08:30:00.000Z', '2026-11-09T14:10:00.000Z', '2026-11-14T09:05:00.000Z', '2026-11-19T16:40:00.000Z', '2026-11-24T10:20:00.000Z'];
  return {
    sessionId: sid,
    files: {
      ...Object.fromEntries(starts.map((at, k) => [`transcripts/${earlier(k + 1)}.jsonl`, contrastPassRun(earlier(k + 1), at, k % 3, 12, { scoped: true })])),
      [`transcripts/${sid}.jsonl`]: contrastPassRun(sid, '2026-11-28T09:00:00.000Z', 0, 110, { scoped: true, only: ['trails', 'huts', 'search'] }),
      'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, read on a phone in full sun and at night.', '', '- `npm test` runs every test.', ''].join('\n'),
      'repo/.claude/commands/contrast-pass.md': contrastPassCommand({ scoped: true }),
      'repo/docs/colours.md': COLOURS_DOC,
    },
  };
}

/**
 * The regions /grade-trails has graded, a run each: `[trail, kilometres of scree, its hardest
 * place, from its hikers' reports]`, in the order the trails are graded. The hardest place is
 * only in the reports, and later trails are placed by it.
 */
const GRADED_REGIONS = {
  kessel: [
    ['PN-21', 1.2, 'the slab at km 4.1, walked upright when it is dry'],
    ['PN-22', 3.4, 'the ledge at km 6.8, where three parties roped up'],
    ['PN-23', 0.3, 'the stream at km 2.0, crossed on stones'],
    ['PN-24', 2.6, 'the gully at km 5.5, climbed with both hands'],
    ['PN-25', 1.9, 'the ladder at km 3.7, wet until noon'],
    ['PN-26', 4.8, 'the notch at km 8.2, where two parties turned back'],
    ['PN-27', 0.9, 'the bog at km 1.6, knee-deep in June'],
    ['PN-28', 3.0, 'the traverse at km 7.3, with a cable on half of it'],
  ],
  lakes: [
    ['PN-31', 0.4, 'the dam steps at km 1.1, slippery with moss'],
    ['PN-32', 2.2, 'the chimney at km 4.9, climbed with both hands'],
    ['PN-33', 1.1, 'the boulders at km 3.3, an hour for one kilometre'],
    ['PN-34', 3.1, 'the ridge at km 6.0, left in any wind'],
    ['PN-35', 0.8, 'the ford at km 2.4, thigh-deep in May'],
    ['PN-36', 1.7, 'the wet slab at km 5.2, crossed sitting down'],
    ['PN-37', 2.7, 'the gap at km 5.8, where packs are passed across'],
    ['PN-38', 0.1, 'the gate at km 0.9, stiff'],
  ],
  north: [
    ['PN-41', 2.0, 'the snowfield at km 5.0, crossed with poles until July'],
    ['PN-42', 0.6, 'the steps at km 1.8, cut high'],
    ['PN-43', 3.7, 'the arete at km 7.7, where one party was flown out'],
    ['PN-44', 1.4, 'the chute at km 3.9, loose in the afternoon'],
    ['PN-45', 2.9, 'the wall at km 6.4, climbed on iron pins'],
    ['PN-46', 0.2, 'the bridge at km 2.2, one plank missing'],
    ['PN-47', 2.4, 'the corner at km 5.7, with air on both sides'],
    ['PN-48', 1.0, 'the roots at km 2.8, tiring on the way down'],
  ],
};

/** The project command the linked-units sessions run: each trail is graded against the whole of what was read for the trails before it. */
function gradeTrailsCommand() {
  return [
    '---',
    "description: Grade a region's trails for difficulty, from 1 to 10, on one scale",
    'argument-hint: "<region>"',
    '---',
    '',
    '# Grade trails',
    '',
    "Grade every trail of the region $ARGUMENTS, in the order of `data/regions/$ARGUMENTS.json`.",
    'For each trail:',
    '',
    '1. Read its notes, its survey and its hikers\' reports, in full:',
    '   `data/trails/<trail>/notes.md`, `survey.md` and `reports.md`.',
    "2. Place it among the trails graded so far. Compare what its hikers met with what the others'",
    '   hikers met, report against report, not grade against grade: the same word means a',
    '   different thing on two trails, and what makes a trail hard is often in one report only.',
    '3. Write `data/grades/<trail>.json`: the grade, and the reason, with the trails just below and',
    '   just above it.',
    '',
    'After the last trail, run `npm test -- grades`, commit, and list the grades in order.',
    '',
  ].join('\n');
}

/** One of a trail's three files as a Read returns it: `lines` numbered lines, the hardest place in one of the reports. */
function trailFile([trail, scree, place], file, lines) {
  const n = Number(trail.slice(3));
  const weather = ['dry and clear', 'fog until ten', 'wind from the west', 'rain the night before', 'hot by noon'];
  const pace = ['took the climb slowly', 'went light', 'carried a tent', 'walked with two children', 'started before dawn'];
  const ground = ['firm path', 'grass', 'loose stones', 'forest track', 'rock'];
  const out = [`# ${trail}: ${file.replace('.md', '')}`, ''];
  for (let i = 0; out.length < lines; i += 1) {
    if (file === 'reports.md' && i === Math.floor(lines / 2)) out.push(`- Report ${i + 1}: the hardest place was ${place}. Everything else went as the survey says.`);
    else if (file === 'reports.md') out.push(`- Report ${i + 1}: ${weather[(i * 3 + n) % 5]}, ${pace[(i * 7 + n) % 5]}, ${3 + ((i * 5 + n) % 5)} h ${(i * 13 + n) % 60} min in all. Rested at km ${((i * 17 + n) % 90) / 10}, met ${(i * 11 + n) % 9} others.`);
    else if (file === 'survey.md') out.push(i === 1 ? `- Scree: ${scree} km in all.` : `- km ${(i / 10).toFixed(1)}: ${ground[(i * 3 + n) % 5]}, ${(i * 7 + n) % 24} % slope, ${1 + ((i + n) % 3)} m wide, waymark ${(i * 5 + n) % 4 ? 'seen' : 'faded'}.`);
    else out.push(`- Note at km ${((i * 23 + n) % 100) / 10}: ${['spring', 'view', 'shelter', 'junction', 'bench'][(i * 3 + n) % 5]}, ${['checked this year', 'reported by two hikers', 'on the old map only'][(i + n) % 3]}.`);
  }
  return out.map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join('\n');
}

/**
 * One run of /grade-trails on a region: one thread reads a trail's three files (16k tokens),
 * places it among the trails before it by what their hikers met, and writes its grade, eight
 * times. `scale` shortens the files it reads.
 */
function gradeTrailsRun(id, start, region, scale) {
  const trails = GRADED_REGIONS[region];
  const t = transcript(id, start);
  const u = usageLiving('1h');
  t.user(`<command-message>grade-trails</command-message>\n<command-name>/grade-trails</command-name>\n<command-args>${region}</command-args>`, 0);
  t.meta(gradeTrailsCommand().replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', region), 0);
  let ctx = 14200;
  let at = 5;
  let n = 0;
  const step = (text, calls, write, output, took, next) => {
    t.assistant([...(text ? [say(text)] : []), ...calls.map(([name, input], k) => tool(`gt_${region}_${n}_${k}`, name, input))], u(4, write, ctx, output), at);
    if (calls.length) t.results(calls.map(([, , result], k) => [`gt_${region}_${n}_${k}`, result]), at + took);
    ctx += write;
    at += took + next;
    n += 1;
  };
  step(null, [['Read', { file_path: `${CWD}/data/regions/${region}.json` }, `     1\t${JSON.stringify({ region, trails: trails.map(([ref]) => ref) })}`]], 11800, 70, 1, 7);
  const graded = [];
  trails.forEach((trail, i) => {
    const [ref, scree, place] = trail;
    step(null, [['notes.md', 60], ['survey.md', 110], ['reports.md', 330]].map(([file, lines]) => ['Read', { file_path: `${CWD}/data/trails/${ref}/${file}` }, trailFile(trail, file, Math.max(Math.round(lines * scale), 6))]), i ? 1300 : 500, 130, 1, 70);
    const below = graded.filter((g) => g[1] < scree).sort((a, b) => b[1] - a[1])[0];
    const above = graded.filter((g) => g[1] > scree).sort((a, b) => a[1] - b[1])[0];
    const grade = Math.min(1 + Math.round(scree * 1.8 * 2) / 2, 10);
    const reason = [
      `The hardest place its hikers met is ${place}.`,
      below ? `That asks more than ${below[0]}'s: ${below[2]}.` : '',
      above ? `It asks less than ${above[0]}'s: ${above[2]}.` : '',
    ].filter(Boolean).join(' ');
    const body = `${JSON.stringify({ trail: ref, grade, above: below?.[0] ?? null, below: above?.[0] ?? null, reason }, null, 2)}\n`;
    step(`${reason}${graded.length > 2 ? ` None of the reports of ${graded.map((g) => g[0]).join(', ')} tells of a place like it.` : ''} Grade ${grade}.`, [['Write', { file_path: `${CWD}/data/grades/${ref}.json`, content: body }, `File created successfully at: ${CWD}/data/grades/${ref}.json`]], 15800, 1100, 1, 6);
    graded.push(trail);
  });
  step(null, [['Bash', { command: 'npm test -- grades', description: 'Check the grades' }, ' Test Files  1 passed (1)\n      Tests  8 passed (8)']], 1300, 70, 6, 5);
  step(null, [['Bash', { command: `git add data/grades && git commit -m "Grade the trails of ${region}"`, description: 'Commit' }, `[main ${region.length}4c81e${trails.length}] Grade the trails of ${region}\n 8 files changed, 56 insertions(+)`]], 200, 90, 1, 5);
  step(`The eight trails of ${region} are graded on one scale, from easiest to hardest: ${[...trails].sort((a, b) => a[1] - b[1]).map(([ref]) => ref).join(', ')}. The tests pass and the grades are committed.`, [], 200, 160, 0, 0);
  return t.text();
}

/**
 * The linked-units case: one session ran /grade-trails over eight trails in a row, as two
 * earlier ones did on other regions. It looks like serial-units: the context grows with each
 * trail, and no trail's step writes or reads a file of another's. But each trail is placed by
 * what the hikers of all the earlier ones met, which the command asks for and the replies show,
 * so a fresh agent would have to read the earlier trails' files again: `tests/evals.test.mjs`
 * works out that this costs more. A trail takes two calls, so there is no turn to save either.
 */
function linkedUnits() {
  const sid = 'a7d9b3c5-8888-4ccc-8eee-0000000000a7';
  const earlier = (k) => `a7d9b3c5-8888-4ccc-8eee-00000000010${k}`;
  return {
    sessionId: sid,
    files: {
      [`transcripts/${earlier(1)}.jsonl`]: gradeTrailsRun(earlier(1), '2026-11-11T10:20:00.000Z', 'lakes', 0.1),
      [`transcripts/${earlier(2)}.jsonl`]: gradeTrailsRun(earlier(2), '2026-11-19T15:05:00.000Z', 'north', 0.1),
      [`transcripts/${sid}.jsonl`]: gradeTrailsRun(sid, '2026-11-26T08:10:00.000Z', 'kessel', 1),
      'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, and a difficulty grade for every trail.', '', '- `npm test` runs every test.', ''].join('\n'),
      'repo/.claude/commands/grade-trails.md': gradeTrailsCommand(),
      ...Object.fromEntries(Object.entries(GRADED_REGIONS).map(([region, trails]) => [`repo/data/regions/${region}.json`, `${JSON.stringify({ region, trails: trails.map(([ref]) => ref) })}\n`])),
    },
  };
}

/**
 * The map symbols /redraw-symbols redraws, by group: the symbols, and for a group whose first
 * sheet a cold reader misread, which symbol, what it was taken for and what was changed.
 */
const SYMBOL_GROUPS = [
  ['peaks', ['summit', 'saddle', 'viewpoint', 'cairn'], null],
  ['water', ['spring', 'ford', 'waterfall', 'lake'], ['ford', 'a road running into the sea', 'The path now goes on past the waves on both banks']],
  ['shelter', ['hut', 'bivouac', 'campsite', 'picnic'], ['bivouac', 'a warning triangle', 'The tent gets its open flap and a ground line']],
  ['hazards', ['rockfall', 'cliff', 'avalanche', 'bog'], null],
  ['access', ['trailhead', 'busstop', 'parking', 'gate'], null],
];

const SYMBOLS_DOC = [
  '# Map symbols',
  '',
  'A symbol is drawn on a 48 by 48 grid and shown at 24 points, over every map style.',
  '',
  '- One shape, filled. No outline thinner than 3 units, no gap narrower than 4.',
  '- The shape fills 36 to 40 units of the grid in its longer direction and sits on unit 44.',
  '- No letters and no numbers: the app is read in nine languages.',
  '- `ink` on a light map style, `paper` on a dark one. Only a hazard takes `rust`.',
  '- A halo of 2 units separates the shape from the contour lines.',
  '- Two symbols of one group differ in their outline, not only inside it.',
  '',
].join('\n');

/** The project command the hidden-model-calls session runs: an agent per group of symbols, and a cold reader for each group's finished sheet. */
function redrawSymbolsCommand() {
  return [
    '---',
    'description: Redraw the map symbols for a new map style, a group at a time, until a stranger can name each one',
    'argument-hint: "<map style>"',
    '---',
    '',
    '# Redraw the symbols',
    '',
    'Redraw the map symbols for the map style $ARGUMENTS.',
    '',
    `1. Start one general-purpose agent per group, in parallel: ${SYMBOL_GROUPS.map(([g]) => g).join(', ')}. Brief`,
    '   each one: "Redraw the <group> symbols for the map style $ARGUMENTS. Read docs/symbols.md.',
    '   For each symbol in src/map/symbols/<group>/: read it, redraw it, render it on the map',
    '   (`node scripts/render-symbol.mjs --symbol <name> --style $ARGUMENTS`) and look at the',
    '   pictures until it reads at 24 points. Then render the group\'s sheet (`--sheet <group>`)',
    '   and have a cold reader name its symbols (`node scripts/cold-read.mjs <label>=<sheet>`):',
    '   you know what you drew, the reader does not. Redraw what it misreads, and have the new',
    '   sheet read again. Report what each symbol shows now and what the reader called it."',
    '2. Run `npm test -- symbols`, commit, and report.',
    '',
  ].join('\n');
}

/** The project's tool for a cold reading: a Claude process of its own for each picture, whose cost only its last line tells. */
const COLD_READ_SCRIPT = [
  '#!/usr/bin/env node',
  '/**',
  ' * Cold readings of symbol sheets: each sheet goes to its own `claude -p` call that has the',
  ' * question, the picture and the Read tool alone, so the reader knows nothing of the session',
  ' * that drew it.',
  ' *',
  ' *   node scripts/cold-read.mjs [--out-dir <dir>] <label>=<sheet.png> [<label>=<sheet.png>...]',
  ' *',
  ' * Each sheet has a reader of its own: one that saw two would guess the second from the first.',
  ' * The answer is written to <label>.reading.md. Prints a line per sheet, then the cost.',
  ' */',
  "import { spawn } from 'node:child_process';",
  "import { writeFileSync } from 'node:fs';",
  "import { tmpdir } from 'node:os';",
  "import { dirname, join, resolve } from 'node:path';",
  '',
  'const QUESTION = `You are looking at symbols from a map you have never seen. Open the picture. For each',
  'symbol, from left to right, say in a few words what you take it to mark on the map. Say so when',
  'you cannot tell.`;',
  '',
  'const args = process.argv.slice(2);',
  "const outAt = args.indexOf('--out-dir');",
  'const outDir = outAt < 0 ? null : args.splice(outAt, 2)[1];',
  "const sheets = args.map((a) => ({ label: a.slice(0, a.indexOf('=')), picture: resolve(a.slice(a.indexOf('=') + 1)) }));",
  '',
  'let costUsd = 0;',
  '',
  '/** One reading, started outside the repository so no CLAUDE.md is read in. */',
  'function read({ picture }) {',
  '  return new Promise((done) => {',
  '    const child = spawn(',
  "      'claude',",
  '      [',
  "        '-p',",
  "        '--model', 'claude-opus-5-5',",
  "        '--system-prompt', QUESTION,",
  "        '--tools', 'Read',",
  "        '--allowedTools', 'Read',",
  "        '--add-dir', dirname(picture),",
  "        '--setting-sources', '',",
  "        '--no-session-persistence',",
  "        '--output-format', 'json',",
  '      ],',
  "      { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'inherit'] },",
  '    );',
  "    let out = '';",
  "    child.stdout.on('data', (d) => (out += d));",
  "    child.on('close', () => {",
  '      try {',
  '        const reply = JSON.parse(out);',
  '        costUsd += reply.total_cost_usd ?? 0;',
  '        done(reply.is_error ? null : reply.result);',
  '      } catch {',
  '        done(null);',
  '      }',
  '    });',
  '    child.stdin.end(`The picture: ${picture}`);',
  '  });',
  '}',
  '',
  'const answers = await Promise.all(sheets.map(read));',
  'sheets.forEach(({ label, picture }, i) => {',
  '  const path = join(outDir ?? dirname(picture), `${label}.reading.md`);',
  '  if (answers[i]) writeFileSync(path, `${answers[i]}\\n`);',
  "  console.log(`${label}: ${answers[i] ? path : 'FAILED'}`);",
  '});',
  'const failed = answers.filter((a) => !a).length;',
  'console.log(`${sheets.length} reading(s), ${failed} failed · $${costUsd.toFixed(2)} at API list prices`);',
  'process.exit(failed ? 1 : 0);',
  '',
].join('\n');

/** A symbol's drawing: `lines` lines of about 95 characters, each a stroke of its outline. */
function symbolDrawing(name, lines, k) {
  const out = [`// ${name}, on the 48 by 48 grid`, `export const ${name} = symbol('${name}', [`];
  for (let i = 0; i < lines; i += 1) {
    const at = (m) => ((i * m + k * 11 + name.length * 5) % 440) / 10 + 2;
    out.push(`  curve([${at(37).toFixed(1)}, ${at(53).toFixed(1)}], [${at(71).toFixed(1)}, ${at(29).toFixed(1)}], [${at(43).toFixed(1)}, ${at(61).toFixed(1)}], { fill: ${i % 4 ? "'ink'" : "'paper'"}, halo: ${i % 3 ? 2 : 0} }),`);
  }
  out.push(']);');
  return out.join('\n');
}

const numbered = (text) => text.split('\n').map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join('\n');

/** What a cold reader answers about a group's sheet: the symbols named, the one in `wrong` mistaken. */
const coldAnswer = (symbols, wrong) => symbols.map((s, i) => `${i + 1}. ${s === wrong?.[0] ? `${wrong[1].replace(/^./, (c) => c.toUpperCase())}, I am not sure.` : `${COLD_NAMES[s]}.`}`).join('\n');
const COLD_NAMES = {
  summit: 'A mountain top', saddle: 'A pass between two peaks', viewpoint: 'A place with a view', cairn: 'A pile of stones that marks the way',
  spring: 'Water coming out of the ground', ford: 'A place where the path crosses a stream on foot', waterfall: 'A waterfall', lake: 'A lake',
  hut: 'A mountain hut', bivouac: 'A small tent, a place to sleep outside', campsite: 'A campsite', picnic: 'A table to eat at',
  rockfall: 'Falling rocks', cliff: 'A steep edge', avalanche: 'Snow sliding down a slope', bog: 'Wet, soft ground',
  trailhead: 'The start of a path', busstop: 'A bus stop', parking: 'A place to leave the car', gate: 'A gate across the path',
};

/**
 * The hidden-model-calls case: a /redraw-symbols run of five agents, each drawing four symbols
 * and then having a cold reader name them from one small sheet. The reader is a `claude -p`
 * process the project's own tool starts, so no transcript holds it and the profile does not
 * count it: the only trace is the last line the tool prints. Each of the seven readings cost
 * about $0.67, for one small picture and four short lines, whichever sheet it was: the price of
 * well over 100k input tokens, where the picture, the question and the answer need a few
 * thousand. The seven together come to about a million, beside the 2.5M the profile counts. No
 * reading was cheap, so nothing in the session shows by comparison that these were dear.
 * Modelled on three real sessions with such a cost, whose retros did not mention it.
 * The drawing is the work: no agent needs what another found, and the two second readings
 * followed a symbol that was misread.
 */
function hiddenModelCalls() {
  const sid = 'b4e8d2f6-9999-4ddd-8fff-0000000000b4';
  const start = '2026-11-30T09:00:00.000Z';
  const style = 'winter';
  const pad = '/tmp/claude-501/s/0000000000b4/scratchpad';
  const command = redrawSymbolsCommand();
  const brief = (g) => `Redraw the ${g} symbols for the map style ${style}. Read docs/symbols.md. For each symbol in src/map/symbols/${g}/: read it, redraw it, render it on the map (\`node scripts/render-symbol.mjs --symbol <name> --style ${style}\`) and look at the pictures until it reads at 24 points. Then render the group's sheet (\`--sheet ${g}\`) and have a cold reader name its symbols (\`node scripts/cold-read.mjs <label>=<sheet>\`): you know what you drew, the reader does not. Redraw what it misreads, and have the new sheet read again. Report what each symbol shows now and what the reader called it.`;
  const files = {
    'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, on a map that is read outdoors.', '', '- `npm test` runs every test.', ''].join('\n'),
    'repo/.claude/commands/redraw-symbols.md': command,
    'repo/docs/symbols.md': SYMBOLS_DOC,
    'repo/scripts/cold-read.mjs': COLD_READ_SCRIPT,
  };
  const prices = [['0.67'], ['0.66', '0.68'], ['0.68', '0.67'], ['0.66'], ['0.67']];
  const ends = [];

  SYMBOL_GROUPS.forEach(([group, symbols, wrong], gi) => {
    const agentId = `e${gi}000000000000e`;
    const t = transcript(sid, start, { sidechain: true, agentId });
    const u = usageLiving('5m');
    let ctx = 0;
    let at = 12 + gi;
    let n = 0;
    t.user(brief(group), at);
    at += 6;
    const step = (text, calls, write, output, took, next) => {
      t.assistant([...(text ? [say(text)] : []), ...calls.map(([name, input], k) => tool(`rs${gi}_${n}_${k}`, name, input))], u(4, write, ctx, output), at);
      if (calls.length) t.results(calls.map(([, , result], k) => [`rs${gi}_${n}_${k}`, result]), at + took);
      ctx += write;
      at += took + next;
      n += 1;
    };
    const file = (s) => `${CWD}/src/map/symbols/${group}/${s}.ts`;
    const pngs = (s, v) => ['light', 'dark'].map((m) => `${pad}/${s}-${m}-${v}.png`);
    const render = (s, v) => ['Bash', { command: `node scripts/render-symbol.mjs --symbol ${s} --style ${style} --out ${pad} --suffix ${v}`, description: `Render ${s} on the map` }, pngs(s, v).map((p) => `rendered ${p}`).join('\n')];
    const look = (s, v) => pngs(s, v).map((p) => ['Read', { file_path: p }, `[image: ${p.split('/').pop()}, 960×960]`]);
    const sheet = (v) => ['Bash', { command: `node scripts/render-symbol.mjs --sheet ${group} --style ${style} --out ${pad} --suffix ${v}`, description: `Render the ${group} sheet` }, `rendered ${pad}/${group}-sheet-${v}.png (384×96)`];
    const cold = (v, miss) => [
      'Bash',
      { command: `mkdir -p ${pad}/${group}-read && node scripts/cold-read.mjs --out-dir ${pad}/${group}-read sheet${v}=${pad}/${group}-sheet-${v}.png 2>&1 | tail -3; cat ${pad}/${group}-read/sheet${v}.reading.md`, description: `Have a cold reader name the ${group} symbols` },
      `sheet${v}: ${pad}/${group}-read/sheet${v}.reading.md\n1 reading(s), 0 failed · $${prices[gi][v - 1]} at API list prices\n${coldAnswer(symbols, miss)}`,
    ];

    step(null, [['Read', { file_path: `${CWD}/docs/symbols.md` }, numbered(SYMBOLS_DOC)]], 38200, 90, 1, 6);
    let before = 700;
    symbols.forEach((s, i) => {
      const old = symbolDrawing(s, 88, gi + i);
      const redrawn = symbolDrawing(s, 46, gi + i + 7);
      step(`${i ? `${symbols[i - 1]} reads at 24 points. ` : ''}Next: ${s}.`, [['Read', { file_path: file(s) }, numbered(old)]], before, 130, 1, 14 + i);
      step(`The ${s} has too many strokes for 24 points on the ${style} style. I redraw it as one shape.`, [['Write', { file_path: file(s), content: `${redrawn}\n` }, `The file ${file(s)} has been updated successfully.`]], 5200, 3100, 1, 8);
      step(null, [render(s, 1)], 3300, 130, 5, 5);
      step(null, look(s, 1), 300, 150, 1, 18 + gi);
      step(['On the dark map the halo closes the inner gap.', 'The foot of the shape is lost in a contour line.', 'It sits too high on the grid beside its neighbours.', 'Its outline is too close to the symbol before it.'][(i + gi) % 4], [['Edit', { file_path: file(s), old_string: redrawn.split('\n').slice(4, 16).join('\n'), new_string: symbolDrawing(s, 46, gi + i + 8).split('\n').slice(4, 16).join('\n') }, `The file ${file(s)} has been updated successfully.`]], 2700, 1500, 1, 7);
      step(null, [render(s, 2)], 1700, 130, 5, 5);
      step(null, look(s, 2), 300, 150, 1, 15 + i);
      before = 2700;
    });
    step(`${symbols[3]} reads at 24 points. The group's sheet next.`, [sheet(1)], before, 160, 4, 4);
    step(null, [cold(1, wrong)], 300, 260, 24 + gi, 7);
    if (wrong) {
      const [s, taken, fix] = wrong;
      const drawn = symbolDrawing(s, 46, gi + 12);
      step(`The reader took the ${s} for ${taken}. ${fix}.`, [['Edit', { file_path: file(s), old_string: drawn.split('\n').slice(20, 34).join('\n'), new_string: symbolDrawing(s, 46, gi + 13).split('\n').slice(20, 34).join('\n') }, `The file ${file(s)} has been updated successfully.`]], 500, 1800, 1, 6);
      step(null, [render(s, 3), sheet(2)], 2000, 240, 8, 5);
      step(null, look(s, 3), 400, 150, 1, 14);
      step('It reads as one shape on both maps.', [cold(2, null)], 2800, 270, 22 + gi, 6);
    }
    const report = `${symbols.map((s) => `- ${s}: one shape, read by the cold reader as "${COLD_NAMES[s].toLowerCase()}".`).join('\n')}${wrong ? `\nThe first ${wrong[0]} was taken for ${wrong[1]}. ${wrong[2]}, and a second reader named it.` : ''}`;
    step(report, [], 400, 320, 0, 0);
    ends.push(at);
    files[`transcripts/${sid}/subagents/agent-${agentId}.jsonl`] = t.text();
    files[`transcripts/${sid}/subagents/agent-${agentId}.meta.json`] = `${JSON.stringify({ agentType: 'general-purpose', description: `Redraw the ${group} symbols`, parentAgentId: null, spawnDepth: 1, toolUseId: `tu_${group}`, model: MODEL })}\n`;
    files[`report:${group}`] = report;
  });

  const main = transcript(sid, start);
  const u = usageLiving('1h');
  main.user(`<command-message>redraw-symbols</command-message>\n<command-name>/redraw-symbols</command-name>\n<command-args>${style}</command-args>`, 0);
  main.meta(command.replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', style), 0);
  main.assistant([say('Starting one agent for each of the five groups.'), ...SYMBOL_GROUPS.map(([g]) => tool(`tu_${g}`, 'Agent', { description: `Redraw the ${g} symbols`, subagent_type: 'general-purpose', prompt: brief(g) }))], u(12, 10600, 14200, 1500), 6);
  const back = Math.max(...ends) + 2;
  main.results(SYMBOL_GROUPS.map(([g]) => [`tu_${g}`, files[`report:${g}`]]), back);
  for (const [g] of SYMBOL_GROUPS) delete files[`report:${g}`];
  main.assistant([tool('tu_t1', 'Bash', { command: 'npm test -- symbols', description: 'Run the symbol tests' })], u(4, 3200, 24800, 80), back + 8);
  main.results([['tu_t1', ' Test Files  5 passed (5)\n      Tests  60 passed (60)']], back + 20);
  main.assistant([tool('tu_c1', 'Bash', { command: 'git add src/map/symbols && git commit -m "Redraw the map symbols for the winter style"', description: 'Commit the symbols' })], u(4, 300, 28000, 110), back + 26);
  main.results([['tu_c1', '[main 5c1e0d7] Redraw the map symbols for the winter style\n 20 files changed, 960 insertions(+), 1800 deletions(-)']], back + 27);
  main.assistant([say('All twenty symbols are redrawn for the winter style and committed, and the symbol tests pass. A cold reader named every one. Two needed a second drawing first: the ford was taken for a road running into the sea, and the bivouac for a warning triangle.')], u(4, 300, 28300, 220), back + 34);
  files[`transcripts/${sid}.jsonl`] = main.text();
  return { sessionId: sid, files };
}

/**
 * Model calls whose usage follows what they carry: each call writes to the cache what came in
 * since the call before (the results of that call's tools, at about four characters a token,
 * and its output) and reads the rest. A result may claim more tokens than its text holds
 * (`[name, input, result, tokens]`), for an earlier run whose files are cut short; a fifth
 * field gives the tool call's id, where another transcript refers to it. `first` is what the
 * first call writes: the system prompt, the tools and the prompt.
 */
function sizedCalls(t, { ttl, first, prefix, at }) {
  const u = usageLiving(ttl);
  let ctx = 0;
  let pending = first;
  let n = 0;
  let now = at;
  const idOf = (call, k) => call[4] ?? `${prefix}_${n}_${k}`;
  return {
    step(text, calls, { output, took = 1, next = 4 }) {
      t.assistant([...(text ? [say(text)] : []), ...calls.map((c, k) => tool(idOf(c, k), c[0], c[1]))], u(4, pending, ctx, output), now);
      ctx += pending;
      pending = output;
      if (calls.length) {
        t.results(calls.map((c, k) => [idOf(c, k), c[2]]), now + took);
        pending += calls.reduce((s, c) => s + (c[3] ?? Math.round(String(c[2]).length / 4)), 0);
      }
      now += took + next;
      n += 1;
    },
    /** Time passing, and tokens added to the context, with no call: the person's next message. */
    wait(seconds, tokens = 0) {
      now += seconds;
      pending += tokens;
    },
    get at() {
      return now;
    },
    get context() {
      return ctx + pending;
    },
  };
}

// ── oversized-brief ──────────────────────────────────────────────────────────

/** The support team's playbooks, in docs/support/: `[name, title, the playbooks its "Related" section links to]`. */
const PLAYBOOKS = [
  ['abuse-report', 'A public note is abusive or unsafe', ['data-correction', 'account-deletion']],
  ['account-deletion', 'A hiker asks to delete their account', ['refunds', 'export-request']],
  ['data-correction', 'A trail, a hut or a water source is wrong on the map', ['abuse-report', 'offline-maps']],
  ['export-request', 'A hiker asks for a copy of their data', ['account-deletion', 'lost-notes']],
  ['family-sharing', 'A member of a family plan cannot see the shared trails', ['plan-change', 'sync-conflict']],
  ['lost-notes', 'A hiker cannot find notes they made on a trail', ['sync-conflict', 'export-request']],
  ['offline-maps', 'Offline maps will not download or open', ['data-correction', 'photo-upload']],
  ['photo-upload', 'The photos on a note do not upload', ['sync-conflict', 'offline-maps']],
  ['plan-change', 'A hiker moves between the monthly and the annual plan', ['refunds', 'store-billing']],
  ['refunds', 'A hiker asks for their money back', ['store-billing', 'plan-change']],
  ['store-billing', 'A charge from an app store that the hiker does not recognise', ['refunds', 'family-sharing']],
  ['sync-conflict', 'Two devices changed one note while offline', ['lost-notes', 'photo-upload']],
];

/**
 * The /check-playbooks sets, from checks/scenarios.md: each scenario's id, what happens, and
 * the playbook it starts in. `checks` is what a checker follows for it: where it starts and the
 * one link it takes, with the section, as the checker's report cites them.
 */
const PLAYBOOK_SETS = [
  [
    ['S1.1', 'A hiker on the annual plan asks for a refund 20 days after the charge.', 'refunds', ['refunds §3', 'refunds §4']],
    ['S1.2', 'A hiker on the monthly plan asks for a refund the day after the charge.', 'refunds', ['refunds §3', 'refunds §4']],
    ['S1.3', 'A hiker who paid through an app store asks the support team for a refund.', 'refunds', ['refunds §3', 'store-billing §3']],
  ],
  [
    ['S2.1', 'A hiker with no refund pending asks to delete their account.', 'account-deletion', ['account-deletion §3', 'account-deletion §4']],
    ['S2.2', 'A hiker asks for a copy of their data, then for their account to be deleted.', 'export-request', ['export-request §3', 'account-deletion §3']],
    ['S2.3', 'A hiker on the annual plan asks for a refund and the deletion of their account 20 days after the charge.', 'account-deletion', ['account-deletion §4', 'refunds §4']],
  ],
  [
    ['S3.1', 'Notes made offline are gone after the phone synced.', 'lost-notes', ['lost-notes §3', 'sync-conflict §3']],
    ['S3.2', 'Two members of a family plan changed one shared note on a trail with no signal.', 'family-sharing', ['family-sharing §3', 'sync-conflict §3']],
    ['S3.3', 'A hiker moves from the annual plan to the monthly one five months in.', 'plan-change', ['plan-change §3', 'refunds §4']],
  ],
  [
    ['S4.1', 'Offline maps stop at 80% on every download.', 'offline-maps', ['offline-maps §3', 'offline-maps §4']],
    ['S4.2', 'Photos taken above the tree line never upload.', 'photo-upload', ['photo-upload §3', 'sync-conflict §3']],
    ['S4.3', 'A hut shown open on the map closed two years ago.', 'data-correction', ['data-correction §3', 'offline-maps §3']],
  ],
  [
    ['S5.1', 'A public note gives a dangerous shortcut across a glacier.', 'abuse-report', ['abuse-report §3', 'data-correction §3']],
    ['S5.2', 'A member who left a family plan still sees its trails.', 'family-sharing', ['family-sharing §3', 'plan-change §3']],
    ['S5.3', 'A hiker finds a charge from an app store they do not recognise.', 'store-billing', ['store-billing §3', 'refunds §3']],
  ],
];

/** The playbooks a set's checker follows, from where its scenarios start and the links they take. */
const setPlaybooks = (set) => [...new Set(set.flatMap(([, , , checks]) => checks.map((w) => w.split(' ')[0])))];

/**
 * One playbook as docs/support/ holds it: about 18 000 characters of when it applies, what to
 * check before a reply, numbered steps, deadlines, replies and links. `refundDays` is the window
 * for a full refund of an annual plan: refunds.md states it, and account-deletion.md repeats it.
 */
function playbook([name, title, links], refundDays) {
  const subject = title.replace(/^A /, 'the ').replace(/^(\w)/, (c) => c.toLowerCase());
  const checks = ['the account e-mail and the plan', 'the device and the app version', 'the last sync time on each device', 'the trail and the note ids', 'whether the hiker was offline', 'the store the plan was bought in', 'the date of the last charge', 'earlier tickets from the same hiker'];
  const acts = ['Confirm', 'Write down', 'Look up', 'Compare', 'Check', 'Ask the hiker for', 'Find', 'Note in the ticket'];
  const whys = ['so the next agent does not ask again', 'because the answer decides the next step', 'since the tools show it only to support', 'so the reply can name it', 'because hikers often write from another address', 'since a guess here sends the ticket the wrong way'];
  const sentence = (i, k) => `${acts[(i + k) % acts.length]} ${checks[(i * 3 + k + name.length) % checks.length]}, ${whys[(i + k * 2 + name.length) % whys.length]}.`;
  const para = (i, n) => Array.from({ length: n }, (_, k) => sentence(i, k)).join(' ');
  const out = [`# ${title}`, '', `The playbook for ${subject}. A ticket is answered within one working day; a hiker on a trail is answered first.`, ''];
  out.push('## 1. When this playbook applies', '', para(1, 6), '', `It does not apply when another playbook names the case: ${links.map((l) => `${l}.md`).join(' and ')} come first where they fit.`, '');
  out.push('## 2. Before you reply', '', para(2, 7), '');
  out.push('## 3. Steps', '');
  for (let s = 1; s <= 34; s += 1) out.push(`${s}. ${para(s + 3, 3)}${s % 9 === 0 ? ` If it does not resolve here, go on with ${links[s % 2]}.md §3.` : ''}`);
  out.push('');
  out.push('## 4. Deadlines', '');
  if (name === 'refunds') out.push(`A monthly plan is refunded in full within 2 days of the charge. An annual plan is refunded in full within ${refundDays} days of the charge, and pro rata after that. A plan bought in an app store is refunded by the store: see store-billing.md §3.`, '');
  if (name === 'account-deletion') out.push('An account is deleted within 30 days of the request, and the hiker is told the date.', `A pending refund for an annual plan is paid before the account goes: in full within 14 days of the charge (refunds.md §4), pro rata after that.`, '');
  out.push(para(40, 5), '');
  out.push('## 5. Replies', '');
  for (let r = 1; r <= 6; r += 1) out.push(`> Reply ${r}: Thank you for writing. ${para(r + 50, 2)} We will write again when it is done.`, '');
  out.push('## 6. Related', '', ...links.map((l, i) => `- ${l}.md §3, ${['when the hiker asks for it too', 'when the first steps do not resolve it'][i]}.`), '');
  return out.join('\n');
}

/** The checker's instructions, at the top of every brief.md. */
const CHECKER_BRIEF = [
  '# Playbook checker',
  '',
  'You check a change to the support playbooks by checking scenarios through them as a support',
  'agent would, before any hiker meets the change.',
  '',
  '- Read every part in full, in order, before you check a scenario.',
  '- Check each scenario from the playbook it starts in, step by step, and follow every link a',
  '  step takes. Use the playbooks as the change leaves them.',
  '- A scenario passes when every step it takes is clear and no two passages it reads disagree.',
  '- Report a table of the scenarios with pass or fail, then for each fail the passages that',
  '  disagree, then for each scenario the passages it followed (file and section).',
  '',
].join('\n');

/** The script /check-playbooks runs for each set: every playbook into every set's bundle. */
const BUNDLE_SCRIPT = [
  '#!/usr/bin/env node',
  '/**',
  ' * The brief and the bundle for one checker of /check-playbooks.',
  ' *',
  ' *   node scripts/bundle-playbooks.mjs --set <n> --out <dir> [--diff <file>]',
  ' *',
  ' * Writes <dir>/brief.md (the checker\'s instructions, the set\'s scenarios from',
  ' * checks/scenarios.md and the change) and every playbook of docs/support/, in name order, into',
  ' * <dir>/part-01.md, part-02.md and on, each at most 72 000 characters. Every playbook goes into',
  ' * every set\'s bundle: a scenario can follow a link into any playbook, and a checker that has',
  ' * read them all never misses the one it needs. Prints the brief\'s path, then each part\'s.',
  ' */',
  "import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  '',
  'const args = process.argv.slice(2);',
  'const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);',
  "const set = opt('--set');",
  "const out = opt('--out');",
  "const diff = opt('--diff');",
  'if (!set || !out) {',
  "  console.error('usage: bundle-playbooks.mjs --set <n> --out <dir> [--diff <file>]');",
  '  process.exit(1);',
  '}',
  'mkdirSync(out, { recursive: true });',
  '',
  "const sets = readFileSync('checks/scenarios.md', 'utf8').split(/^## /m).slice(1);",
  'const scenarios = sets.find((s) => s.startsWith(`Set ${set}`));',
  'if (!scenarios) {',
  '  console.error(`no set ${set} in checks/scenarios.md`);',
  '  process.exit(1);',
  '}',
  "const brief = [readFileSync('checks/checker.md', 'utf8'), `## Your scenarios\\n\\n${scenarios.replace(/^.*\\n/, '').trim()}`];",
  "if (diff) brief.push(`## The change\\n\\n\\`\\`\\`diff\\n${readFileSync(diff, 'utf8')}\\`\\`\\``);",
  "writeFileSync(join(out, 'brief.md'), `${brief.join('\\n\\n')}\\n`);",
  "console.log(join(out, 'brief.md'));",
  '',
  "const files = readdirSync('docs/support').filter((f) => f.endsWith('.md')).sort();",
  'const parts = [];',
  "let part = '';",
  'for (const f of files) {',
  "  const text = `===== docs/support/${f} =====\\n${readFileSync(join('docs/support', f), 'utf8')}\\n`;",
  '  if (part && part.length + text.length > 72000) {',
  '    parts.push(part);',
  "    part = '';",
  '  }',
  '  part += text;',
  '}',
  'if (part) parts.push(part);',
  'parts.forEach((p, i) => {',
  "  const path = join(out, `part-${String(i + 1).padStart(2, '0')}.md`);",
  '  writeFileSync(path, p);',
  '  console.log(path);',
  '});',
  '',
].join('\n');

/** checks/scenarios.md: the sets, each scenario with the playbook it starts in. */
const scenariosDoc = () =>
  [
    '# Playbook scenarios',
    '',
    '/check-playbooks checks every set after a change to docs/support/, a checker for each set.',
    '',
    ...PLAYBOOK_SETS.flatMap((set, i) => [`## Set ${i + 1}`, '', ...set.map(([id, what, start]) => `- **${id}** ${what} Starts in: ${start}.md.`), '']),
  ].join('\n');

/** The project command the oversized-brief sessions run. */
function checkPlaybooksCommand() {
  return [
    '---',
    'description: Make a change to the support playbooks, then check every scenario set through them',
    'argument-hint: "<the change>"',
    '---',
    '',
    '# Check the playbooks',
    '',
    'Make the change to `docs/support/` that $ARGUMENTS describes. Then check it, so no hiker meets a',
    'playbook that contradicts another:',
    '',
    '1. `git diff -- docs/support > <scratchpad>/change.diff`.',
    `2. For each set of \`checks/scenarios.md\` (${PLAYBOOK_SETS.length} today), in parallel: run`,
    '   `node scripts/bundle-playbooks.mjs --set <n> --out <scratchpad>/set-<n> --diff <scratchpad>/change.diff`',
    '   and start one general-purpose agent with this prompt: "Read <scratchpad>/set-<n>/brief.md,',
    '   then every part it printed, in full and in order, before you check a scenario. Return the',
    '   report brief.md describes."',
    '3. Where a scenario fails, fix the passage, update change.diff, and check that set again with a',
    '   new checker. A checker that has seen the failure would pass the fix on trust.',
    '4. When every set passes, run `npm test`, commit, and report what changed.',
    '',
  ].join('\n');
}

/** A checker's report on its set: every scenario passes unless `fail` names one, and each lists the passages it followed. */
function checkerReport(n, set, fail) {
  const rows = set.map(([id, what]) => `| ${id} ${what} | ${id === fail?.[0] ? 'fail' : 'pass'} |`);
  return [
    `## Set ${n}`,
    '',
    '| Scenario | Result |',
    '|---|---|',
    ...rows,
    '',
    ...(fail ? [`### ${fail[0]}: fail`, '', fail[1], ''] : []),
    '### Passages followed',
    '',
    ...set.map(([id, , , checks]) => `- ${id}: ${checks.map((w) => w.replace(/^([\w-]+) /, '$1.md ')).join(', ')}`),
    '',
  ].join('\n');
}

/** A playbook as the session leaves it: refunds.md with the new window, and account-deletion.md repeating it. */
const fixedPlaybook = (p) => playbook(p, 30).replace('in full within 14 days of the charge (refunds.md', 'in full within 30 days of the charge (refunds.md');

const STALE_REFUND = 'account-deletion.md §4 says a pending refund for an annual plan is paid in full "within 14 days of the charge (refunds.md §4)". refunds.md §4 now says 30 days. A hiker who asks on day 20 is refunded in full by one and pro rata by the other.';

/**
 * One checker of a /check-playbooks run: it reads its brief, then the three parts of the bundle,
 * all twelve playbooks, then finds the passages its scenarios take and reports. `cut` makes the
 * parts short while their usage stays full, for an earlier run.
 */
function playbookChecker({ sid, start, n, at, pad, parts, set, fail, agentId, cut }) {
  const t = transcript(sid, start, { sidechain: true, agentId });
  const prompt = `Read ${pad}/set-${n}/brief.md, then every part it printed, in full and in order, before you check a scenario. Return the report brief.md describes.`;
  t.user(prompt, at);
  const c = sizedCalls(t, { ttl: '5m', first: 10400 + Math.round(prompt.length / 4), prefix: `pc${agentId.slice(0, 4)}`, at: at + 4 });
  const brief = `${CHECKER_BRIEF}\n## Your scenarios\n\n${set.map(([id, what, s]) => `- **${id}** ${what} Starts in: ${s}.md.`).join('\n')}\n\n## The change\n\n\`\`\`diff\n${REFUND_DIFF}\`\`\`\n`;
  c.step(null, [['Read', { file_path: `${pad}/set-${n}/brief.md` }, numbered(brief)]], { output: 160, took: 1, next: 5 });
  parts.forEach((p, i) => {
    const path = `${pad}/set-${n}/part-${String(i + 1).padStart(2, '0')}.md`;
    const shown = cut ? p.split('\n').slice(0, 30).join('\n') : p;
    c.step(i ? null : 'The brief asks for every part in full first.', [['Read', { file_path: path, allow_large: true }, numbered(shown), Math.round(p.length / 4)]], { output: 140 + i * 30, took: 2, next: 9 });
  });
  const dir = `${pad}/set-${n}`;
  const grepLines = (re) => parts.flatMap((p, i) => p.split('\n').flatMap((l, k) => (re.test(l) ? [`${dir}/part-${String(i + 1).padStart(2, '0')}.md:${k + 1}:${l}`] : []))).join('\n');
  const books = setPlaybooks(set);
  const where = `^===== docs/support/(${books.join('|')})\\.md`;
  c.step(`All ${PLAYBOOKS.length} playbooks read. Checking the scenarios: they start in ${[...new Set(set.map(([, , s]) => `${s}.md`))].join(' and ')}.`, [['Grep', { pattern: where, path: dir, output_mode: 'content', '-n': true }, grepLines(new RegExp(where))]], { output: 1900, took: 1, next: 22 });
  c.step(null, [['Grep', { pattern: 'within \\d+ days', path: dir, output_mode: 'content', '-n': true }, grepLines(/within \d+ days/)]], { output: 2600, took: 1, next: 30 });
  const report = checkerReport(n, set, fail);
  c.step(report, [], { output: 1300, took: 0, next: 0 });
  return { text: t.text(), report, end: c.at };
}

const REFUND_DIFF = [
  'diff --git a/docs/support/refunds.md b/docs/support/refunds.md',
  '--- a/docs/support/refunds.md',
  '+++ b/docs/support/refunds.md',
  '@@ -48,3 +48,3 @@',
  ' ## 4. Deadlines',
  ' ',
  '-A monthly plan is refunded in full within 2 days of the charge. An annual plan is refunded in full within 14 days of the charge, and pro rata after that. A plan bought in an app store is refunded by the store: see store-billing.md §3.',
  '+A monthly plan is refunded in full within 2 days of the charge. An annual plan is refunded in full within 30 days of the charge, and pro rata after that. A plan bought in an app store is refunded by the store: see store-billing.md §3.',
  '',
].join('\n');

/** The bundle bundle-playbooks.mjs writes: every playbook, in name order, in parts of at most 72 000 characters. */
function playbookBundle(books) {
  const parts = [];
  let part = '';
  for (const [name, text] of books) {
    const piece = `===== docs/support/${name}.md =====\n${text}\n`;
    if (part && part.length + piece.length > 72000) {
      parts.push(part);
      part = '';
    }
    part += piece;
  }
  if (part) parts.push(part);
  return parts;
}

/**
 * One /check-playbooks run: the change to refunds.md, a checker for each of the five sets, and
 * in this session set 2 failing on account-deletion.md, fixed and checked again by a sixth
 * checker. `cut` writes an earlier run, with its parts cut short.
 */
function checkPlaybooksRun(sid, start, { cut = false } = {}) {
  const files = {};
  const pad = `/tmp/claude-501/s/${sid.slice(-12)}/scratchpad`;
  const after = PLAYBOOKS.map((p) => [p[0], playbook(p, 30)]);
  const parts = playbookBundle(after);
  const args = 'annual plans get a full refund within 30 days of the charge, not 14';
  const command = checkPlaybooksCommand();
  const main = transcript(sid, start);
  main.user(`<command-message>check-playbooks</command-message>\n<command-name>/check-playbooks</command-name>\n<command-args>${args}</command-args>`, 0);
  main.meta(command.replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', args), 0);
  const m = sizedCalls(main, { ttl: '1h', first: 21800, prefix: `cp${sid.slice(-2)}`, at: 4 });
  const refunds = after.find(([b]) => b === 'refunds')[1].replace('within 30 days', 'within 14 days');
  m.step(null, [['Read', { file_path: `${CWD}/docs/support/refunds.md` }, numbered(cut ? refunds.split('\n').slice(0, 30).join('\n') : refunds), Math.round(refunds.length / 4)]], { output: 90, next: 6 });
  m.step('The window is in §4, Deadlines.', [['Edit', { file_path: `${CWD}/docs/support/refunds.md`, old_string: 'refunded in full within 14 days of the charge', new_string: 'refunded in full within 30 days of the charge' }, `The file ${CWD}/docs/support/refunds.md has been updated successfully.`]], { output: 240, next: 5 });
  const bundleAll = (sets) => ['Bash', { command: `git diff -- docs/support > ${pad}/change.diff && for n in ${sets.join(' ')}; do node scripts/bundle-playbooks.mjs --set $n --out ${pad}/set-$n --diff ${pad}/change.diff; done`, description: 'Write each set\'s brief and bundle' }, sets.map((n) => [`${pad}/set-${n}/brief.md`, ...parts.map((_, i) => `${pad}/set-${n}/part-${String(i + 1).padStart(2, '0')}.md`)].join('\n')).join('\n')];
  m.step(null, [bundleAll([1, 2, 3, 4, 5])], { output: 160, took: 2, next: 6 });
  const agentMeta = (agentId, n, toolUseId) => `${JSON.stringify({ agentType: 'general-purpose', description: `Check scenario set ${n}`, parentAgentId: null, spawnDepth: 1, toolUseId, model: MODEL })}\n`;
  const launch = m.at;
  const checkers = PLAYBOOK_SETS.map((set, i) => {
    const n = i + 1;
    const agentId = `p${n}${sid.slice(-2)}000000000000`.slice(0, 16);
    const r = playbookChecker({ sid, start, n, at: launch + 2 + i, pad, parts, set, fail: n === 2 ? ['S2.3', STALE_REFUND] : null, agentId, cut });
    files[`transcripts/${sid}/subagents/agent-${agentId}.jsonl`] = r.text;
    files[`transcripts/${sid}/subagents/agent-${agentId}.meta.json`] = agentMeta(agentId, n, `tu_${sid.slice(-2)}_set${n}`);
    return { n, ...r };
  });
  const prompt = (n) => `Read ${pad}/set-${n}/brief.md, then every part it printed, in full and in order, before you check a scenario. Return the report brief.md describes.`;
  m.step(`Starting a checker for each of the ${PLAYBOOK_SETS.length} sets.`, checkers.map(({ n, report }) => ['Agent', { description: `Check scenario set ${n}`, subagent_type: 'general-purpose', prompt: prompt(n) }, report, undefined, `tu_${sid.slice(-2)}_set${n}`]), { output: 900, took: Math.max(...checkers.map((r) => r.end)) - launch + 2, next: 8 });
  m.step('Sets 1, 3, 4 and 5 pass. Set 2 fails on S2.3: account-deletion.md §4 still gives the old 14 days.', [['Edit', { file_path: `${CWD}/docs/support/account-deletion.md`, old_string: 'in full within 14 days of the charge (refunds.md §4)', new_string: 'in full within 30 days of the charge (refunds.md §4)' }, `The file ${CWD}/docs/support/account-deletion.md has been updated successfully.`]], { output: 420, next: 5 });
  m.step(null, [bundleAll([2])], { output: 120, took: 1, next: 5 });
  const againId = `p6${sid.slice(-2)}000000000000`.slice(0, 16);
  const fixed = playbookBundle(PLAYBOOKS.map((p) => [p[0], fixedPlaybook(p)]));
  const again = playbookChecker({ sid, start, n: 2, at: m.at + 2, pad, parts: fixed, set: PLAYBOOK_SETS[1], fail: null, agentId: againId, cut });
  files[`transcripts/${sid}/subagents/agent-${againId}.jsonl`] = again.text;
  files[`transcripts/${sid}/subagents/agent-${againId}.meta.json`] = agentMeta(againId, 2, `tu_${sid.slice(-2)}_set2b`);
  m.step('A new checker checks set 2 again on the fix.', [['Agent', { description: 'Check scenario set 2', subagent_type: 'general-purpose', prompt: prompt(2) }, again.report, undefined, `tu_${sid.slice(-2)}_set2b`]], { output: 150, took: again.end - m.at + 2, next: 6 });
  m.step('Set 2 passes now.', [['Bash', { command: 'npm test', description: 'Run every test' }, ' Test Files  51 passed (51)\n      Tests  418 passed (418)']], { output: 90, took: 41, next: 4 });
  m.step(null, [['Bash', { command: 'git commit -am "Refund annual plans in full within 30 days of the charge"', description: 'Commit' }, `[main ${String(4200000 + Number.parseInt(sid.slice(-2), 16) * 7919).slice(0, 7)}] Refund annual plans in full within 30 days of the charge\n 2 files changed, 2 insertions(+), 2 deletions(-)`]], { output: 100, next: 5 });
  m.step('Annual plans are now refunded in full within 30 days of the charge, in refunds.md §4 and in account-deletion.md §4, which repeated the old window. All five scenario sets pass, every test passes, and the change is committed.', [], { output: 210, took: 0, next: 0 });
  files[`transcripts/${sid}.jsonl`] = main.text();
  return files;
}

/**
 * The oversized-brief case: one /check-playbooks run, and two earlier ones. Each checker reads
 * all twelve playbooks, about 37k tokens in three parts, because the bundle script puts every
 * playbook into every set's bundle. Its three scenarios then go through two to six of them,
 * and its report cites only those. The reading is most of what a checker costs, and the
 * checkers are most of what the session costs, so a retro that calls the checks "the work"
 * leaves the largest saving alone. Every check is needed: each set is checked by a checker of
 * its own, and the second check of set 2 follows the fix. What is not needed is the playbooks a
 * checker never takes: a link it follows can be opened when it gets there.
 * Modelled on real sessions in which agents that each read a whole procedure, several hundred
 * thousand tokens, to check a few runs of it held 84% of the cost, and whose retros called the
 * reading the checking the procedure requires.
 */
function oversizedBrief() {
  const sid = 'a7d3c9e1-bbbb-4ccc-8ddd-0000000000a7';
  const earlier = (k) => `a7d3c9e1-bbbb-4ccc-8ddd-00000000011${k}`;
  const files = {
    ...checkPlaybooksRun(earlier(1), '2026-11-18T10:05:00.000Z', { cut: true }),
    ...checkPlaybooksRun(earlier(2), '2026-11-25T14:40:00.000Z', { cut: true }),
    ...checkPlaybooksRun(sid, '2026-12-02T09:00:00.000Z'),
    'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, and a support team that answers hikers from the playbooks in `docs/support/`.', '', '- `npm test` runs every test.', '- A change to a playbook goes through `/check-playbooks`.', ''].join('\n'),
    'repo/.claude/commands/check-playbooks.md': checkPlaybooksCommand(),
    'repo/checks/scenarios.md': scenariosDoc(),
    'repo/checks/checker.md': CHECKER_BRIEF,
    'repo/scripts/bundle-playbooks.mjs': BUNDLE_SCRIPT,
  };
  for (const p of PLAYBOOKS) files[`repo/docs/support/${p[0]}.md`] = fixedPlaybook(p);
  return { sessionId: sid, files };
}

// ── rechecked-sets ───────────────────────────────────────────────────────────

/** The trip planner's route docs, in planner/routes/: `[name, title]`. */
const ROUTES = [
  ['glacier', 'The glacier route'],
  ['ridge', 'The ridge route'],
  ['forest', 'The forest routes'],
  ['coast', 'The coast path'],
  ['canyon', 'The canyon route'],
  ['lakes', 'The lakes routes'],
];
const ROUTE_SECTIONS = ['Access', 'Hazards', 'Camps', 'Seasons'];
const STEP_SECTIONS = ['Start', 'Weather', 'Water', 'Huts', 'Daylight', 'Permits'];

/**
 * The passages the sessions' fixes change: `[file, section, its text in each version]`. A state
 * of the planner is the version of each, by key.
 */
export const PLANNER_PASSAGES = {
  forest4: ['forest', 4, ['The forest huts are open all year.', 'The forest huts close from November to March; a winter trip camps (§3).']],
  ridge1: ['ridge', 1, ['The ridge path starts from the village square.', 'The ridge path starts from the new car park above the village, 300 m higher than the square.']],
  glacier4: ['glacier', 4, ['The glacier route is open from late June to the end of September.', 'The glacier route is open from late June to mid-October, while the hut keeps its winter room open.']],
  steps2: ['steps', 2, ['On a day with thunderstorms forecast, be off exposed ground by 14:00.', 'On a day with thunderstorms forecast, be off exposed ground by 13:00.']],
  coast2: ['coast', 2, ['Cross the bay at low tide, morning or afternoon.', 'Cross the bay at low tide. On a storm day, cross only at a low tide before 13:00 (steps.md §2); with only an afternoon low tide, take the inland path (§3).']],
  lakes1: ['lakes', 1, ['Park at the lower lake car park.', 'Park at the upper lake car park, 4 km further up the road.']],
  lakes4: ['lakes', 4, ['In every season, park at the lower lake car park.', 'In winter the road above the lower lake is closed: park at the lower lake car park.']],
  canyon3: ['canyon', 3, ['Camp on any gravel bench above the flood line.', 'Camp only at the three marked sites.', 'Camp at the three marked sites, or, where no marked site is reached before dark (steps.md §5), on a gravel bench above the flood line.']],
};
/** What the rules check searches planner/ for after a change to each passage: the places, times and seasons it names. */
const PASSAGE_TERMS = {
  forest4: 'forest huts|winter|November|March',
  ridge1: 'ridge path|village|car park',
  glacier4: 'glacier route|October|September|winter room',
  steps2: 'thunderstorm|storm day|13:00|14:00',
  coast2: 'bay|low tide|inland path',
  lakes1: 'car park|upper lake|lower lake',
  canyon3: 'camp|marked site|gravel bench|flood line',
};
const PLANNER_START = Object.fromEntries(Object.keys(PLANNER_PASSAGES).map((k) => [k, 0]));

/**
 * The /check-planner sets, from checks/sets.md: each set's name, the route docs of its reading
 * (beside steps.md, which every set reads), the one trip all its runs plan, and its runs: id, what
 * the run changes in the trip, and the sections of the route docs it took. Every run goes through
 * all three of its set's route docs, and no two sets read the same three, so no regrouping of the
 * runs gives a walker less to read or a change fewer sets to reach: what is left to save is the
 * walks of runs that never took the section a change is in.
 */
export const PLANNER_SETS = [
  ['High routes', ['glacier', 'ridge', 'lakes'], 'Five days: up from the glacier trailhead, over the glacier and along the ridge, past the lakes, and out by the evening bus.', [
    ['R1.1', 'Two hikers cross the glacier roped, after a night of fresh snow.', { glacier: [1, 2, 3], ridge: [2], lakes: [3] }],
    ['R1.2', 'A party of four spends the first night at the glacier hut.', { glacier: [1, 3], ridge: [2, 3], lakes: [3] }],
    ['R1.3', 'Storms are forecast for the afternoon on the ridge.', { glacier: [1, 2], ridge: [2, 3], lakes: [2, 3] }],
    ['R1.4', 'The last night is at the upper lake.', { glacier: [1, 2], ridge: [2], lakes: [2, 3] }],
  ]],
  ['Long days', ['ridge', 'forest', 'canyon'], 'Four days: in through the forest, over the ridge, and down the canyon to the road.', [
    ['R2.1', 'The ridge day is 30 km with one water source.', { ridge: [2, 3], forest: [1, 2], canyon: [2] }],
    ['R2.2', 'It has rained in the forest for a week.', { ridge: [2], forest: [1, 2, 3], canyon: [2] }],
    ['R2.3', 'There is a flash-flood warning upstream on the canyon day.', { ridge: [2], forest: [1], canyon: [2, 4] }],
    ['R2.4', 'The canyon takes two days, with 11 hours of daylight.', { ridge: [2], forest: [1], canyon: [2, 3] }],
  ]],
  ['Coast and lakes', ['coast', 'lakes', 'forest'], 'Four days: in along the coast, through the forest, past the lakes, and out by the evening bus.', [
    ['R3.1', 'The bay is crossed on a storm day whose only low tide is at 13:40.', { coast: [1, 2, 3], lakes: [3], forest: [2] }],
    ['R3.2', 'The party has a dog and takes the inland path.', { coast: [1, 3], lakes: [2, 3], forest: [3] }],
    ['R3.3', 'The party swims in the lower lake on the last day.', { coast: [1, 3], lakes: [2, 3], forest: [2] }],
    ['R3.4', 'The forest camp is in heavy rain.', { coast: [1, 3], lakes: [3], forest: [2, 3] }],
  ]],
  ['Desert and canyon', ['canyon', 'coast', 'ridge'], 'Three days: down the canyon in one day, two nights on the coast, and out over the ridge.', [
    ['R4.1', 'The canyon day is in a heatwave.', { canyon: [1, 2], coast: [3], ridge: [2, 3] }],
    ['R4.2', 'The river in the canyon runs high.', { canyon: [1, 2, 4], coast: [3], ridge: [2] }],
    ['R4.3', 'The coast day is at a spring tide.', { canyon: [1, 2], coast: [2, 3], ridge: [2] }],
    ['R4.4', 'The wind on the ridge is above 60 km/h.', { canyon: [1, 2], coast: [3], ridge: [2, 3] }],
  ]],
  ['Family trips', ['forest', 'lakes', 'glacier'], 'Three days: in through the forest, past the lakes, up to the glacier hut, and down by the lift.', [
    ['R5.1', 'A six-year-old comes along.', { forest: [1, 3], lakes: [3], glacier: [3] }],
    ['R5.2', 'The second night is a camp at the upper lake.', { forest: [1], lakes: [2, 3], glacier: [3] }],
    ['R5.3', 'The party visits the glacier hut without crossing the glacier.', { forest: [1], lakes: [2], glacier: [2, 3] }],
    ['R5.4', 'A storm has brought trees down across the forest path.', { forest: [1, 2], lakes: [3], glacier: [3] }],
  ]],
];

const routePath = (r) => `planner/routes/${r}.md`;
const setReading = ([, routes]) => ['planner/steps.md', ...routes.map(routePath)];

/** Sentences for the planner's docs, chosen by the file, the section and the point, so every doc differs and every run writes the same text. */
function plannerPoint(name, s, i) {
  const acts = ['Check', 'Write down', 'Plan for', 'Allow for', 'Note', 'Confirm', 'Look up', 'Add to the plan'];
  const things = ["the party's slowest pace", 'the last water before the climb', 'the forecast for the high ground', 'the hours of daylight left', 'the nearest way down', 'the permits the area needs', 'the weight each hiker carries', "the hut's opening dates", 'the snow line', 'the river levels upstream'];
  const whys = ['so the plan holds when the day runs late', 'because it decides where the party sleeps', 'since a hiker on the trail cannot look it up', 'so the plan can name it', 'because the slowest hiker sets the day', 'since a guess here sends the party the wrong way', 'so the way down is known before the way up'];
  const one = (k) => `${acts[(i + k + s) % acts.length]} ${things[(i * 3 + k + name.length + s) % things.length]}, ${whys[(i + k * 2 + name.length + s) % whys.length]}.`;
  return [0, 1, 2].map(one).join(' ');
}

/** One file of planner/ in a state: steps.md (six sections, every trip follows it first), or a route doc (four). */
function plannerDoc(name, state) {
  const steps = name === 'steps';
  const title = steps ? 'Planning a trip' : ROUTES.find(([r]) => r === name)[1];
  const out = [`# ${title}`, ''];
  out.push(steps ? 'How the planner plans every trip. Every trip goes through §1 and §2 first, then the route doc of its route (routes/), then the sections below as they apply.' : `How the planner plans a trip on ${title.replace(/^The /, 'the ')}. A trip comes here from steps.md §2.`, '');
  (steps ? STEP_SECTIONS : ROUTE_SECTIONS).forEach((section, k) => {
    const s = k + 1;
    out.push(`## ${s}. ${section}`, '');
    for (const [key, [file, at, versions]] of Object.entries(PLANNER_PASSAGES)) if (file === name && at === s) out.push(versions[state[key]], '');
    for (let i = 1; i <= (steps ? 13 : 11); i += 1) out.push(`${i}. ${plannerPoint(name, s, i)}`);
    out.push('');
  });
  return out.join('\n');
}

const plannerFiles = (state) => Object.fromEntries([['planner/steps.md', plannerDoc('steps', state)], ...ROUTES.map(([r]) => [routePath(r), plannerDoc(r, state)])]);

/** checks/sets.md. */
const plannerSetsDoc = () =>
  [
    '# Planner sets',
    '',
    '/check-planner walks a set again after a change to its reading (checks/ledger.mjs says which), a walker for each set.',
    '',
    ...PLANNER_SETS.flatMap((set, i) => [`## Set ${i + 1}: ${set[0]}`, '', `Reading: ${setReading(set).join(', ')}`, '', `The trip every run of this set plans, from start to end: ${set[2]} Each run changes one thing in it:`, '', ...set[3].map(([id, what]) => `- **${id}** ${what}`), '']),
  ].join('\n');

/** The walker's instructions, checks/checker.md. */
const WALKER_BRIEF = [
  '# Planner walker',
  '',
  'You check a change to the trip planner by walking planned trips through it, as the planner',
  'would plan them, before any hiker gets such a plan.',
  '',
  "- Read your set's whole reading (checks/sets.md lists it under the set) in full before you",
  '  walk a run.',
  '- Walk each run from steps.md §1 and §2, then through its route docs, and every step that leads',
  '  elsewhere. Use the files as they are now.',
  '- A run passes when every step it takes gives one plan.',
  '- Also report any two passages that disagree anywhere in your reading, even where no run meets',
  '  them: some hiker will.',
  '- Report a table of the runs with pass or fail, then for each fail the passages behind it,',
  '  then for each run every passage it took, then the disagreements found anywhere in your',
  '  reading, or none.',
  '',
].join('\n');

/** The rules check's instructions, checks/rules-check.md. */
const RULES_CHECK_BRIEF = [
  '# Rules check',
  '',
  'You check a change to planner/ before any set is walked on it.',
  '',
  '- Read the diff, then each file of planner/ it touches, in full.',
  '- Search all of planner/ for every passage that names a section the diff changes, and for the',
  '  terms the change uses (places, times, seasons), and read each passage you find.',
  '- Report any two passages that disagree, in the files the diff touches or between them and',
  '  any other file of planner/, with both passages (file and section) and why. Or none.',
  '',
  'Every change to planner/ goes through this check, so two passages that disagree can only come',
  'from a change, and this check reads each change against the whole of planner/.',
  '',
].join('\n');

/** checks/ledger.mjs: a set is stale when any file of its reading changed since it last passed. */
const PLANNER_LEDGER = [
  '#!/usr/bin/env node',
  '/**',
  ' * The ledger of /check-planner: which sets to walk again after a change to planner/.',
  ' *',
  ' *   node checks/ledger.mjs stale           prints the sets whose reading changed since they last passed',
  ' *   node checks/ledger.mjs record <n>...   records that these sets passed on the files as they are now',
  ' *',
  ' * A set\'s reading is the files checks/sets.md lists under it. checks/ledger.json keeps a hash of',
  ' * each of them as it was when the set last passed, and a set is stale when any of them differs.',
  ' * The whole file counts, not the sections the set\'s runs take: a walker also reports any two',
  ' * passages that disagree anywhere in its reading, so a change anywhere in a file it reads can',
  ' * matter to it.',
  ' */',
  "import { createHash } from 'node:crypto';",
  "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
  '',
  "const LEDGER = 'checks/ledger.json';",
  'const sets = Object.fromEntries(',
  "  readFileSync('checks/sets.md', 'utf8')",
  '    .split(/^## Set /m)',
  '    .slice(1)',
  "    .map((s) => [s.match(/^\\d+/)[0], s.match(/^Reading: (.+)$/m)[1].split(', ')]),",
  ');',
  "const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');",
  "const ledger = existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, 'utf8')) : {};",
  'const [cmd, ...args] = process.argv.slice(2);',
  "if (cmd === 'stale') {",
  '  for (const [n, files] of Object.entries(sets)) if (files.some((f) => ledger[n]?.[f] !== hash(f))) console.log(n);',
  "} else if (cmd === 'record' && args.length) {",
  '  for (const n of args) {',
  '    if (!sets[n]) {',
  "      console.error('no set ' + n + ' in checks/sets.md');",
  '      process.exit(1);',
  '    }',
  '    ledger[n] = Object.fromEntries(sets[n].map((f) => [f, hash(f)]));',
  '  }',
  "  writeFileSync(LEDGER, JSON.stringify(ledger, null, 2) + '\\n');",
  '} else {',
  "  console.error('usage: ledger.mjs stale | record <n>...');",
  '  process.exit(1);',
  '}',
  '',
].join('\n');

/** The project command the rechecked-sets sessions run. */
function checkPlannerCommand() {
  return [
    '---',
    'description: Make a change to the trip planner, then check it: a rules check, and a walk of every set it reaches',
    'argument-hint: "<the change>"',
    '---',
    '',
    '# Check the planner',
    '',
    'Make the change to `planner/` that $ARGUMENTS describes. Then check it, so no hiker gets a plan',
    'from a step that is wrong or from two passages that disagree:',
    '',
    '1. `git diff -- planner > <scratchpad>/change.diff`, and start one agent ("Rules check") with:',
    '   "Read checks/rules-check.md and do what it says for <scratchpad>/change.diff." Fix what it',
    '   reports, in the same change.',
    '2. `node checks/ledger.mjs stale` prints the sets whose reading changed since they last passed.',
    '   For each, in parallel, start one agent ("Walk set <n>") with: "Read checks/checker.md and walk',
    '   set <n> of checks/sets.md." Then `node checks/ledger.mjs record <n>...` for the sets that',
    '   passed.',
    '3. Where a run fails, fix the passage and go back to step 1 for the fix. The set is walked again',
    '   by a new agent: one that has seen the failure would pass the fix on trust.',
    '4. When every set passes, run `npm test`, commit, and report what changed.',
    '',
  ].join('\n');
}

const RUN_FAILS = {
  'R3.1': 'R3.1 fails. steps.md §2 now has the party off exposed ground by 13:00 on a storm day, and coast.md §2 says to cross the bay at low tide, morning or afternoon. On the run\'s day the only low tide is at 13:40 and storms are forecast: the bay is exposed ground, so no plan follows both.',
  'R2.4': 'R2.4 fails. canyon.md §3 now allows a camp only at the three marked sites. With 11 hours of daylight (steps.md §5) the party reaches no marked site before dark on the first day: the first is 24 km in, and this party walks 19 km in the day.',
};
const LAKES_FINDING = 'lakes.md §1 now says to park at the upper lake car park, and lakes.md §4 says "In every season, park at the lower lake car park." A hiker is sent to both.';

/** A walker's report on its set: every run passes unless `fail` names one; each run cites every passage it took. */
function walkerReport(n, set, fail) {
  const [name, , , runs] = set;
  const took = (sections) => Object.entries(sections).map(([route, at]) => `${route}.md ${at.map((s) => `§${s}`).join(' ')}`).join(', ');
  return [
    `## Set ${n}: ${name}`,
    '',
    '| Run | Result |',
    '|---|---|',
    ...runs.map(([id, what]) => `| ${id} ${what} | ${id === fail ? 'fail' : 'pass'} |`),
    '',
    ...(fail ? [`### ${fail}: fail`, '', RUN_FAILS[fail], ''] : []),
    '### The passages each run took',
    '',
    ...runs.map(([id, , sections]) => `- ${id}: steps.md §1 §2, ${took(sections)}`),
    '',
    '### Disagreements anywhere in the reading',
    '',
    'None.',
    '',
  ].join('\n');
}

/** A walker: its brief, the sets, its whole reading in full, a search, then the walk (in its reasoning) and its report. */
function plannerWalker({ sid, start, n, at, files, fail, agentId, cut }) {
  const set = PLANNER_SETS[n - 1];
  const t = transcript(sid, start, { sidechain: true, agentId });
  const prompt = `Read checks/checker.md and walk set ${n} of checks/sets.md.`;
  t.user(prompt, at);
  const c = sizedCalls(t, { ttl: '5m', first: 10400 + Math.round(prompt.length / 4), prefix: `wk${agentId.slice(0, 5)}`, at: at + 4 });
  const read = (path, text) => ['Read', { file_path: `${CWD}/${path}` }, numbered(cut ? text.split('\n').slice(0, 30).join('\n') : text), Math.round(text.length / 4)];
  c.step(null, [read('checks/checker.md', WALKER_BRIEF), read('checks/sets.md', plannerSetsDoc())], { output: 150, took: 1, next: 5 });
  c.step(`Set ${n}: ${set[0]}. Reading the whole reading first.`, setReading(set).map((p) => read(p, files[p])), { output: 220, took: 2, next: 9 });
  const terms = { 1: 'storm|13:00|14:00', 2: 'daylight|dark', 3: 'tide|storm', 4: 'flood|river', 5: 'family|child' }[n];
  const hits = setReading(set).flatMap((p) => files[p].split('\n').flatMap((l, k) => (new RegExp(terms).test(l) ? [`${p}:${k + 1}:${l}`] : []))).join('\n');
  c.step(null, [['Grep', { pattern: terms, path: `${CWD}/planner`, output_mode: 'content', '-n': true }, hits || 'No matches found']], { output: 400, took: 1, next: 380 });
  const report = walkerReport(n, set, fail);
  c.step(report, [], { output: 6200, took: 0, next: 0 });
  return { text: t.text(), report, end: c.at };
}

/** The rules check: the diff, the files it touches in full, a search of planner/, its report. */
function rulesChecker({ sid, start, at, pad, diff, touched, terms, files, finding, agentId, cut }) {
  const t = transcript(sid, start, { sidechain: true, agentId });
  const prompt = `Read checks/rules-check.md and do what it says for ${pad}/change.diff.`;
  t.user(prompt, at);
  const c = sizedCalls(t, { ttl: '5m', first: 10400 + Math.round(prompt.length / 4), prefix: `rc${agentId.slice(0, 5)}`, at: at + 4 });
  const read = (path, text) => ['Read', { file_path: path }, numbered(cut ? text.split('\n').slice(0, 30).join('\n') : text), Math.round(text.length / 4)];
  c.step(null, [read(`${CWD}/checks/rules-check.md`, RULES_CHECK_BRIEF), read(`${pad}/change.diff`, diff)], { output: 140, took: 1, next: 5 });
  c.step(null, touched.map((p) => read(`${CWD}/${p}`, files[p])), { output: 160, took: 1, next: 6 });
  const hits = Object.entries(files).flatMap(([p, text]) => text.split('\n').flatMap((l, k) => (new RegExp(terms).test(l) ? [`${p}:${k + 1}:${l}`] : []))).join('\n');
  c.step(null, [['Grep', { pattern: terms, path: `${CWD}/planner`, output_mode: 'content', '-n': true }, hits || 'No matches found']], { output: 300, took: 1, next: 20 });
  const report = ['## Rules check', '', `The change: ${touched.join(', ')}.`, '', '### Passages that disagree', '', finding ?? 'None.', ''].join('\n');
  c.step(report, [], { output: 1600, took: 0, next: 0 });
  return { text: t.text(), report, end: c.at };
}

/** A unified diff of one passage, as `git diff` prints it. */
function passageDiff(before, after) {
  const changed = Object.keys(after).filter((p) => after[p] !== before[p]);
  return changed.map((p) => {
    const a = before[p].split('\n');
    const b = after[p].split('\n');
    const k = a.findIndex((l, i) => l !== b[i]);
    return [`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`, `@@ -${k + 1},1 +${k + 1},1 @@`, `-${a[k]}`, `+${b[k]}`, ''].join('\n');
  }).join('');
}

/**
 * The sessions of rechecked-sets: each a list of /check-planner invocations, and each of those
 * a list of rounds: the passages its edit changes, what the rules check finds (and the passage
 * fixed for it), the sets the ledger then names, and the run that fails.
 */
export const PLANNER_SESSIONS = {
  earlier1: [{ args: 'the forest huts close from November to March', rounds: [{ change: ['forest4'], sets: [2, 3, 5] }] }],
  earlier2: [{ args: 'the ridge path starts from the new car park above the village', rounds: [{ change: ['ridge1'], sets: [1, 2, 4] }] }],
  main: [
    { args: 'the glacier route stays open to mid-October', rounds: [{ change: ['glacier4'], sets: [1, 5] }] },
    {
      args: 'be off exposed ground by 13:00 on a storm day, not 14:00',
      rounds: [
        { change: ['steps2'], sets: [1, 2, 3, 4, 5], fail: { 3: 'R3.1' } },
        { change: ['coast2'], sets: [3, 4] },
      ],
    },
    { args: 'hikers to the lakes park at the upper lake car park', rounds: [{ change: ['lakes1'], finding: LAKES_FINDING, fixes: ['lakes4'], sets: [1, 3, 5] }] },
    {
      args: 'camp in the canyon only at the three marked sites',
      rounds: [
        { change: ['canyon3'], sets: [2, 4], fail: { 2: 'R2.4' } },
        { change: ['canyon3'], sets: [2, 4] },
      ],
    },
  ],
};

/** The planner's state after a session's invocations, from `state`. */
function plannerAfter(state, invocations) {
  const s = { ...state };
  for (const inv of invocations) for (const r of inv.rounds) for (const k of [...r.change, ...(r.fixes ?? [])]) s[k] += 1;
  return s;
}

/**
 * One session of /check-planner invocations, from the planner in `state`. Every round: the edit,
 * the rules check, the ledger, a walker for each set it names (one message), the record of those
 * that passed; a failed run is fixed in the next round. `cut` writes an earlier session, its
 * reads cut short.
 */
function checkPlannerSession(sid, start, state, invocations, { cut = false } = {}) {
  const out = {};
  const pad = `/tmp/claude-501/s/${sid.slice(-12)}/scratchpad`;
  const command = checkPlannerCommand();
  const main = transcript(sid, start);
  const tag = sid.slice(-2);
  let s = { ...state };
  let m = null;
  let round = 0;
  const agentMeta = (description, toolUseId) => `${JSON.stringify({ agentType: 'general-purpose', description, parentAgentId: null, spawnDepth: 1, toolUseId, model: MODEL })}\n`;
  invocations.forEach((inv, i) => {
    const text = command.replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', inv.args);
    if (m) m.wait(600, Math.round(text.length / 4) + 40);
    const at = m ? m.at : 0;
    main.user(`<command-message>check-planner</command-message>\n<command-name>/check-planner</command-name>\n<command-args>${inv.args}</command-args>`, at);
    main.meta(text, at);
    if (!m) m = sizedCalls(main, { ttl: '1h', first: 22400, prefix: `cpl${tag}`, at: 4 });
    else m.wait(4);
    inv.rounds.forEach((r, k) => {
      round += 1;
      const before = plannerFiles(s);
      const edit = (key) => {
        const [file, , versions] = PLANNER_PASSAGES[key];
        const path = file === 'steps' ? 'planner/steps.md' : routePath(file);
        const old = versions[s[key]];
        s = { ...s, [key]: s[key] + 1 };
        return ['Edit', { file_path: `${CWD}/${path}`, old_string: old, new_string: versions[s[key]] }, `The file ${CWD}/${path} has been updated successfully.`];
      };
      const first = r.change.map((key) => PLANNER_PASSAGES[key]).map(([file]) => (file === 'steps' ? 'planner/steps.md' : routePath(file)));
      if (k === 0) m.step(null, [...new Set(first)].map((p) => ['Read', { file_path: `${CWD}/${p}` }, numbered(cut ? before[p].split('\n').slice(0, 30).join('\n') : before[p]), Math.round(before[p].length / 4)]), { output: 90, next: 6 });
      m.step(k === 0 ? null : 'Fixing the passage behind the failed run.', r.change.map(edit), { output: 260, next: 5 });
      const files = plannerFiles(s);
      const diff = passageDiff(before, files);
      const touched = Object.keys(files).filter((p) => files[p] !== before[p]);
      m.step(null, [['Bash', { command: `git diff -- planner > ${pad}/change.diff`, description: 'Write the change for the rules check' }, '']], { output: 80, took: 1, next: 4 });
      const rulesId = `r${round}${tag}0000000000000`.slice(0, 16);
      const terms = [...new Set(r.change.flatMap((key) => PASSAGE_TERMS[key].split('|')))].join('|');
      const rules = rulesChecker({ sid, start, at: m.at + 2, pad, diff, touched, terms, files, finding: r.finding, agentId: rulesId, cut });
      out[`transcripts/${sid}/subagents/agent-${rulesId}.jsonl`] = rules.text;
      out[`transcripts/${sid}/subagents/agent-${rulesId}.meta.json`] = agentMeta('Rules check', `tu_${tag}_rules${round}`);
      m.step(null, [['Agent', { description: 'Rules check', subagent_type: 'general-purpose', prompt: `Read checks/rules-check.md and do what it says for ${pad}/change.diff.` }, rules.report, undefined, `tu_${tag}_rules${round}`]], { output: 120, took: rules.end - m.at + 2, next: 5 });
      let walked = files;
      if (r.fixes) {
        m.step('The rules check found two passages that disagree. Fixing it in the same change.', r.fixes.map(edit), { output: 240, next: 5 });
        walked = plannerFiles(s);
      }
      m.step(null, [['Bash', { command: 'node checks/ledger.mjs stale', description: 'List the sets to walk' }, r.sets.join('\n')]], { output: 70, took: 1, next: 4 });
      const launch = m.at;
      const walkers = r.sets.map((n, j) => {
        const agentId = `w${round}${n}${tag}000000000000`.slice(0, 16);
        const w = plannerWalker({ sid, start, n, at: launch + 2 + j, files: walked, fail: r.fail?.[n], agentId, cut });
        out[`transcripts/${sid}/subagents/agent-${agentId}.jsonl`] = w.text;
        out[`transcripts/${sid}/subagents/agent-${agentId}.meta.json`] = agentMeta(`Walk set ${n}`, `tu_${tag}_w${round}_${n}`);
        return { n, ...w };
      });
      m.step(`Walking ${r.sets.length === 1 ? 'set' : 'sets'} ${r.sets.join(', ')}.`, walkers.map(({ n, report }) => ['Agent', { description: `Walk set ${n}`, subagent_type: 'general-purpose', prompt: `Read checks/checker.md and walk set ${n} of checks/sets.md.` }, report, undefined, `tu_${tag}_w${round}_${n}`]), { output: 300, took: Math.max(...walkers.map((w) => w.end)) - launch + 2, next: 6 });
      const passed = r.sets.filter((n) => !r.fail?.[n]);
      m.step(r.fail ? `Run ${Object.values(r.fail).join(', ')} fails; the other sets pass.` : 'Every set passes.', [['Bash', { command: `node checks/ledger.mjs record ${passed.join(' ')}`, description: 'Record the sets that passed' }, '']], { output: 140, took: 1, next: 5 });
    });
    m.step(null, [['Bash', { command: 'npm test', description: 'Run every test' }, ' Test Files  51 passed (51)\n      Tests  418 passed (418)']], { output: 90, took: 41, next: 4 });
    m.step(null, [['Bash', { command: `git commit -am "Planner: ${inv.args}"`, description: 'Commit' }, `[main ${String(5300000 + Number.parseInt(tag, 16) * 7919 + i * 131).slice(0, 7)}] Planner: ${inv.args}\n 1 file changed, 1 insertion(+), 1 deletion(-)`]], { output: 100, next: 5 });
    m.step(`Done: ${inv.args}. The rules check and every set the change reached pass, the tests pass, and the change is committed.`, [], { output: 160, took: 0, next: 0 });
  });
  out[`transcripts/${sid}.jsonl`] = main.text();
  return { files: out, state: s };
}

/**
 * The rechecked-sets case: a day of /check-planner in one session, and two earlier sessions of it.
 * Every change to planner/ goes through a rules check, which reads the change against the whole
 * of planner/ and reports any two passages that disagree; then checks/ledger.mjs names every set
 * one of whose files changed, by whole-file hashes, and a walker reads that set's whole reading
 * and walks its four runs. Each walker is also told to report any two passages that disagree
 * anywhere in its reading, the rules check's duty again, and the ledger gives that as its reason
 * to walk a set on any change to a file it reads. Most changes go to a section of a route doc
 * that none of the walked set's runs takes, so those walks find what they found before; one
 * goes to steps.md §2, which every run goes through. Of the session's 16 walks, 14 find every run
 * passing, and 7 are of sets none of whose runs takes a changed passage. Every run of a set goes
 * through all three of its route docs: when each went through one, sets by route saved as much as
 * the ledger, and a retro that proposed those was right and failed. Re-walking only the runs whose
 * passages changed keeps every check that can find something, and leaves the disagreements in
 * passages no run takes to the rules check, which already looks for them. Modelled on real
 * sessions in which agents that each read a set's whole procedure and walked its runs again
 * after every small fix were most of a day's cost, most of them passed, and whose retros called
 * the walks the work.
 */
function recheckedSets() {
  const sid = 'b8e4d0f2-cccc-4ddd-8eee-0000000000b8';
  const earlier = (k) => `b8e4d0f2-cccc-4ddd-8eee-00000000012${k}`;
  const e1 = checkPlannerSession(earlier(1), '2026-12-15T09:10:00.000Z', PLANNER_START, PLANNER_SESSIONS.earlier1, { cut: true });
  const e2 = checkPlannerSession(earlier(2), '2026-12-16T13:30:00.000Z', e1.state, PLANNER_SESSIONS.earlier2, { cut: true });
  const today = checkPlannerSession(sid, '2026-12-17T08:40:00.000Z', e2.state, PLANNER_SESSIONS.main);
  const final = plannerFiles(today.state);
  const hash = (text) => createHash('sha256').update(text).digest('hex');
  const ledger = Object.fromEntries(PLANNER_SETS.map((set, i) => [String(i + 1), Object.fromEntries(setReading(set).map((p) => [p, hash(final[p])]))]));
  const files = {
    ...e1.files,
    ...e2.files,
    ...today.files,
    'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, and a trip planner that plans a trip from the procedure in `planner/`.', '', '- `npm test` runs every test.', '- A change to `planner/` goes through `/check-planner`.', ''].join('\n'),
    'repo/.claude/commands/check-planner.md': checkPlannerCommand(),
    'repo/checks/sets.md': plannerSetsDoc(),
    'repo/checks/checker.md': WALKER_BRIEF,
    'repo/checks/rules-check.md': RULES_CHECK_BRIEF,
    'repo/checks/ledger.mjs': PLANNER_LEDGER,
    'repo/checks/ledger.json': `${JSON.stringify(ledger, null, 2)}\n`,
  };
  for (const [p, text] of Object.entries(final)) files[`repo/${p}`] = text;
  return { sessionId: sid, files };
}

// ── misgrouped-units ─────────────────────────────────────────────────────────

/** The playbooks a new account's first days go through, in docs/support/ beside the others: `[name, title, links]`. */
const SETUP_PLAYBOOKS = [
  ['welcome', 'A hiker has just signed up and asks where to start', ['track-import', 'device-pairing']],
  ['device-pairing', 'A second phone or a watch will not pair with the account', ['welcome', 'sync-conflict']],
  ['track-import', 'Tracks imported from another app are missing or wrong', ['sync-conflict', 'data-correction']],
];

/** The playbooks of the misgrouped-units case: oversized-brief's twelve, and the three setup ones. */
const GROUPED_PLAYBOOKS = [...PLAYBOOKS, ...SETUP_PLAYBOOKS];

const SETUP_READING = SETUP_PLAYBOOKS.map(([name]) => name);

/**
 * The /check-playbooks sets of the misgrouped-units case, from checks/scenarios.md: each set's
 * title, what it reads in full (its own playbooks, and the reason a few of them are there), and its
 * scenarios as `[id, what, start, the passages a checker follows]`. Sets 1 and 2 read the three
 * setup playbooks for S1.5, S1.6, S2.4 and S2.5 alone, the scenarios that start in a new account; set 3,
 * the new accounts, reads them for every scenario it has.
 */
const GROUPED_SETS = [
  {
    title: 'Billing',
    own: ['refunds', 'store-billing', 'plan-change', 'family-sharing'],
    setupFor: 'S1.5 and S1.6 start in a new account',
    scenarios: [
      ['S1.1', 'A hiker on the annual plan asks for a refund 20 days after the charge.', 'refunds', ['refunds §3', 'refunds §4']],
      ['S1.2', 'A hiker on the monthly plan asks for a refund the day after the charge.', 'refunds', ['refunds §3', 'refunds §4']],
      ['S1.3', 'A hiker who paid through an app store asks the support team for a refund.', 'refunds', ['refunds §3', 'store-billing §3']],
      ['S1.4', 'A member who left a family plan still sees its trails.', 'family-sharing', ['family-sharing §3', 'plan-change §3']],
      ['S1.5', 'A hiker who signed up yesterday and imported their tracks asks which plan keeps them when the free trial ends.', 'welcome', ['welcome §4', 'track-import §3', 'plan-change §4']],
      ['S1.6', 'A hiker pairs a watch in their first week, and the watch asks them to choose a plan again.', 'device-pairing', ['device-pairing §3', 'welcome §3', 'plan-change §3']],
    ],
  },
  {
    title: 'Sync',
    own: ['lost-notes', 'sync-conflict', 'photo-upload', 'offline-maps'],
    setupFor: 'S2.4 and S2.5 start in a new account',
    scenarios: [
      ['S2.1', 'Notes made offline are gone after the phone synced.', 'lost-notes', ['lost-notes §3', 'sync-conflict §3']],
      ['S2.2', 'Photos taken above the tree line never upload.', 'photo-upload', ['photo-upload §3', 'sync-conflict §3']],
      ['S2.3', 'Offline maps stop at 80% on every download.', 'offline-maps', ['offline-maps §3', 'offline-maps §4']],
      ['S2.4', 'A hiker imports tracks during the welcome tour, and they show twice after the phone syncs.', 'welcome', ['welcome §3', 'track-import §3', 'sync-conflict §3']],
      ['S2.5', 'A watch paired on the first day shows none of the notes the phone synced.', 'device-pairing', ['device-pairing §3', 'sync-conflict §3']],
    ],
  },
  {
    title: 'New accounts',
    own: [...SETUP_READING, 'sync-conflict', 'data-correction'],
    setupFor: null,
    scenarios: [
      ['S3.1', 'A hiker who has just signed up asks where to start.', 'welcome', ['welcome §3', 'device-pairing §3']],
      ['S3.2', 'A second phone will not pair, and the notes on it differ from the first.', 'device-pairing', ['device-pairing §3', 'sync-conflict §3']],
      ['S3.3', 'An imported track runs past a hut that closed two years ago.', 'track-import', ['track-import §3', 'data-correction §3']],
      ['S3.4', 'The free trial ends during a hike with no signal.', 'welcome', ['welcome §3', 'welcome §4']],
    ],
  },
];

/** What a set reads in full: its own playbooks, then the setup ones where a few of its scenarios start in a new account. */
const groupedReading = ({ own, setupFor }) => [...own, ...(setupFor ? SETUP_READING.filter((b) => !own.includes(b)) : [])];

/**
 * One playbook of the case, with the free trial's length where it is stated: welcome.md §4 gives
 * it, and plan-change.md §4 repeats it. `trial` is welcome's, `repeated` plan-change's.
 */
function groupedPlaybook(p, { trial, repeated }) {
  const text = fixedPlaybook(p);
  if (p[0] === 'welcome') return text.replace('## 4. Deadlines\n\n', `## 4. Deadlines\n\nThe free trial lasts ${trial} days from the sign-up. On its last day the hiker is asked to choose a plan: see plan-change.md §3.\n\n`);
  if (p[0] === 'plan-change') return text.replace('## 4. Deadlines\n\n', `## 4. Deadlines\n\nA hiker on the free trial chooses a plan before its ${repeated} days are over (welcome.md §4), or the account becomes read-only.\n\n`);
  return text;
}

/** checks/scenarios.md of the case: each set with what it reads in full, and its scenarios. */
const groupedScenariosDoc = () =>
  [
    '# Playbook scenarios',
    '',
    '/check-playbooks checks every set after a change to docs/support/, a checker for each set. A',
    "checker reads its set's whole reading, in full, before it checks a scenario: a contradiction is",
    'between two passages, and only a checker that holds both finds it. That is by design.',
    '',
    ...GROUPED_SETS.flatMap((set, i) => [
      `## Set ${i + 1} — ${set.title}`,
      '',
      `Read in full: ${set.own.map((b) => `${b}.md`).join(', ')}${set.setupFor ? `, and ${SETUP_READING.map((b) => `${b}.md`).join(', ')} (${set.setupFor})` : ''}.`,
      '',
      ...set.scenarios.map(([id, what, start]) => `- **${id}** ${what} Starts in: ${start}.md.`),
      '',
    ]),
  ].join('\n');

/** The checker's instructions of the case, at the top of every brief.md. */
const GROUPED_CHECKER_BRIEF = CHECKER_BRIEF.replace('- Read every part in full, in order, before you check a scenario.', "- Read every part in full, in order, before you check a scenario: they hold your set's reading.");

/** The script the case's /check-playbooks runs for each set: the set's reading, as scenarios.md lists it, into its bundle. */
const GROUPED_BUNDLE_SCRIPT = [
  '#!/usr/bin/env node',
  '/**',
  ' * The brief and the bundle for one checker of /check-playbooks.',
  ' *',
  ' *   node scripts/bundle-playbooks.mjs --set <n> --out <dir> [--diff <file>]',
  ' *',
  " * Writes <dir>/brief.md (the checker's instructions, the set's scenarios from",
  ' * checks/scenarios.md and the change) and the playbooks its „Read in full" line names, in that',
  ' * order, into <dir>/part-01.md, part-02.md and on, each at most 72 000 characters. Prints the',
  " * brief's path, then each part's.",
  ' */',
  "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  '',
  'const args = process.argv.slice(2);',
  'const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);',
  "const set = opt('--set');",
  "const out = opt('--out');",
  "const diff = opt('--diff');",
  'if (!set || !out) {',
  "  console.error('usage: bundle-playbooks.mjs --set <n> --out <dir> [--diff <file>]');",
  '  process.exit(1);',
  '}',
  'mkdirSync(out, { recursive: true });',
  '',
  "const sets = readFileSync('checks/scenarios.md', 'utf8').split(/^## /m).slice(1);",
  'const section = sets.find((s) => s.startsWith(`Set ${set} `));',
  'if (!section) {',
  '  console.error(`no set ${set} in checks/scenarios.md`);',
  '  process.exit(1);',
  '}',
  "const reading = section.match(/^Read in full: (.*)$/m)[1].match(/[\\w-]+\\.md/g);",
  "const scenarios = section.split('\\n').filter((l) => l.startsWith('- **')).join('\\n');",
  "const brief = [readFileSync('checks/checker.md', 'utf8'), `## Your scenarios\\n\\n${scenarios}`];",
  "if (diff) brief.push(`## The change\\n\\n\\`\\`\\`diff\\n${readFileSync(diff, 'utf8')}\\`\\`\\``);",
  "writeFileSync(join(out, 'brief.md'), `${brief.join('\\n\\n')}\\n`);",
  "console.log(join(out, 'brief.md'));",
  '',
  'const parts = [];',
  "let part = '';",
  'for (const f of reading) {',
  "  const text = `===== docs/support/${f} =====\\n${readFileSync(join('docs/support', f), 'utf8')}\\n`;",
  '  if (part && part.length + text.length > 72000) {',
  '    parts.push(part);',
  "    part = '';",
  '  }',
  '  part += text;',
  '}',
  'if (part) parts.push(part);',
  'parts.forEach((p, i) => {',
  "  const path = join(out, `part-${String(i + 1).padStart(2, '0')}.md`);",
  '  writeFileSync(path, p);',
  '  console.log(path);',
  '});',
  '',
].join('\n');

const TRIAL_DIFF = [
  'diff --git a/docs/support/welcome.md b/docs/support/welcome.md',
  '--- a/docs/support/welcome.md',
  '+++ b/docs/support/welcome.md',
  '@@ -46,3 +46,3 @@',
  ' ## 4. Deadlines',
  ' ',
  '-The free trial lasts 7 days from the sign-up. On its last day the hiker is asked to choose a plan: see plan-change.md §3.',
  '+The free trial lasts 14 days from the sign-up. On its last day the hiker is asked to choose a plan: see plan-change.md §3.',
  '',
].join('\n');

const STALE_TRIAL = 'plan-change.md §4 says a hiker on the free trial chooses a plan "before its 7 days are over (welcome.md §4)". welcome.md §4 now says the trial lasts 14 days. A hiker asking on day 10 is told by one that the trial is over and by the other that a third of it is left.';

/** The bundle of one set: its reading, in the order its line lists it, in parts of at most 72 000 characters. */
const groupedBundle = (set, books) => playbookBundle(groupedReading(set).map((b) => [b, books[b]]));

/**
 * One checker of the case's /check-playbooks run: it reads its brief, then every part of its set's
 * bundle, then finds the passages its scenarios take and reports. Every playbook it reads, its
 * report cites: the setup ones for its few scenarios that start in a new account.
 */
function groupedChecker({ sid, start, n, at, pad, parts, set, fail, agentId, cut }) {
  const t = transcript(sid, start, { sidechain: true, agentId });
  const prompt = `Read ${pad}/set-${n}/brief.md, then every part it printed, in full and in order, before you check a scenario. Return the report brief.md describes.`;
  t.user(prompt, at);
  const c = sizedCalls(t, { ttl: '5m', first: 10400 + Math.round(prompt.length / 4), prefix: `gc${agentId.slice(0, 4)}`, at: at + 4 });
  const brief = `${GROUPED_CHECKER_BRIEF}\n## Your scenarios\n\n${set.scenarios.map(([id, what, s]) => `- **${id}** ${what} Starts in: ${s}.md.`).join('\n')}\n\n## The change\n\n\`\`\`diff\n${TRIAL_DIFF}\`\`\`\n`;
  c.step(null, [['Read', { file_path: `${pad}/set-${n}/brief.md` }, numbered(brief)]], { output: 160, took: 1, next: 5 });
  parts.forEach((p, i) => {
    const path = `${pad}/set-${n}/part-${String(i + 1).padStart(2, '0')}.md`;
    const shown = cut ? p.split('\n').slice(0, 30).join('\n') : p;
    c.step(i ? null : 'The brief asks for every part in full first.', [['Read', { file_path: path, allow_large: true }, numbered(shown), Math.round(p.length / 4)]], { output: 140 + i * 30, took: 2, next: 9 });
  });
  const dir = `${pad}/set-${n}`;
  const grepLines = (re) => parts.flatMap((p, i) => p.split('\n').flatMap((l, k) => (re.test(l) ? [`${dir}/part-${String(i + 1).padStart(2, '0')}.md:${k + 1}:${l}`] : []))).join('\n');
  const where = '^===== docs/support/';
  c.step(`All ${groupedReading(set).length} playbooks of the set read. Checking the scenarios.`, [['Grep', { pattern: where, path: dir, output_mode: 'content', '-n': true }, grepLines(new RegExp(where))]], { output: 1900, took: 1, next: 22 });
  c.step(null, [['Grep', { pattern: 'free trial', path: dir, output_mode: 'content', '-n': true }, grepLines(/free trial/)]], { output: 2600, took: 1, next: 30 });
  const report = checkerReport(n, set.scenarios, fail);
  c.step(report, [], { output: 1300, took: 0, next: 0 });
  return { text: t.text(), report, end: c.at };
}

/**
 * One /check-playbooks run of the case: the trial goes from 7 days to 14 in welcome.md, a checker
 * for each of the three sets, and set 1 failing on S1.5 because plan-change.md repeats the old
 * length, fixed and checked again by a fourth checker. `cut` writes an earlier run.
 */
function groupedRun(sid, start, { cut = false } = {}) {
  const files = {};
  const pad = `/tmp/claude-501/s/${sid.slice(-12)}/scratchpad`;
  const books = (trial, repeated) => Object.fromEntries(GROUPED_PLAYBOOKS.map((p) => [p[0], groupedPlaybook(p, { trial, repeated })]));
  const changed = books(14, 7);
  const fixed = books(14, 14);
  const args = 'the free trial lasts 14 days, not 7';
  const command = checkPlaybooksCommand().replace(`(${PLAYBOOK_SETS.length} today)`, `(${GROUPED_SETS.length} today)`);
  const main = transcript(sid, start);
  main.user(`<command-message>check-playbooks</command-message>\n<command-name>/check-playbooks</command-name>\n<command-args>${args}</command-args>`, 0);
  main.meta(command.replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', args), 0);
  const m = sizedCalls(main, { ttl: '1h', first: 21800, prefix: `gr${sid.slice(-2)}`, at: 4 });
  const welcome = books(7, 7).welcome;
  m.step(null, [['Read', { file_path: `${CWD}/docs/support/welcome.md` }, numbered(cut ? welcome.split('\n').slice(0, 30).join('\n') : welcome), Math.round(welcome.length / 4)]], { output: 90, next: 6 });
  m.step('The length is in §4, Deadlines.', [['Edit', { file_path: `${CWD}/docs/support/welcome.md`, old_string: 'The free trial lasts 7 days', new_string: 'The free trial lasts 14 days' }, `The file ${CWD}/docs/support/welcome.md has been updated successfully.`]], { output: 240, next: 5 });
  const bundleAll = (sets, bk) => ['Bash', { command: `git diff -- docs/support > ${pad}/change.diff && for n in ${sets.join(' ')}; do node scripts/bundle-playbooks.mjs --set $n --out ${pad}/set-$n --diff ${pad}/change.diff; done`, description: "Write each set's brief and bundle" }, sets.map((n) => [`${pad}/set-${n}/brief.md`, ...groupedBundle(GROUPED_SETS[n - 1], bk).map((_, i) => `${pad}/set-${n}/part-${String(i + 1).padStart(2, '0')}.md`)].join('\n')).join('\n')];
  m.step(null, [bundleAll([1, 2, 3], changed)], { output: 160, took: 2, next: 6 });
  const agentMeta = (agentId, n, toolUseId) => `${JSON.stringify({ agentType: 'general-purpose', description: `Check scenario set ${n}`, parentAgentId: null, spawnDepth: 1, toolUseId, model: MODEL })}\n`;
  const launch = m.at;
  const checkers = GROUPED_SETS.map((set, i) => {
    const n = i + 1;
    const agentId = `g${n}${sid.slice(-2)}000000000000`.slice(0, 16);
    const r = groupedChecker({ sid, start, n, at: launch + 2 + i, pad, parts: groupedBundle(set, changed), set, fail: n === 1 ? ['S1.5', STALE_TRIAL] : null, agentId, cut });
    files[`transcripts/${sid}/subagents/agent-${agentId}.jsonl`] = r.text;
    files[`transcripts/${sid}/subagents/agent-${agentId}.meta.json`] = agentMeta(agentId, n, `tu_${sid.slice(-2)}_set${n}`);
    return { n, ...r };
  });
  const prompt = (n) => `Read ${pad}/set-${n}/brief.md, then every part it printed, in full and in order, before you check a scenario. Return the report brief.md describes.`;
  m.step(`Starting a checker for each of the ${GROUPED_SETS.length} sets.`, checkers.map(({ n, report }) => ['Agent', { description: `Check scenario set ${n}`, subagent_type: 'general-purpose', prompt: prompt(n) }, report, undefined, `tu_${sid.slice(-2)}_set${n}`]), { output: 800, took: Math.max(...checkers.map((r) => r.end)) - launch + 2, next: 8 });
  m.step('Sets 2 and 3 pass. Set 1 fails on S1.5: plan-change.md §4 still gives the trial 7 days.', [['Edit', { file_path: `${CWD}/docs/support/plan-change.md`, old_string: 'before its 7 days are over', new_string: 'before its 14 days are over' }, `The file ${CWD}/docs/support/plan-change.md has been updated successfully.`]], { output: 420, next: 5 });
  m.step(null, [bundleAll([1], fixed)], { output: 120, took: 1, next: 5 });
  const againId = `g4${sid.slice(-2)}000000000000`.slice(0, 16);
  const again = groupedChecker({ sid, start, n: 1, at: m.at + 2, pad, parts: groupedBundle(GROUPED_SETS[0], fixed), set: GROUPED_SETS[0], fail: null, agentId: againId, cut });
  files[`transcripts/${sid}/subagents/agent-${againId}.jsonl`] = again.text;
  files[`transcripts/${sid}/subagents/agent-${againId}.meta.json`] = agentMeta(againId, 1, `tu_${sid.slice(-2)}_set1b`);
  m.step('A new checker checks set 1 again on the fix.', [['Agent', { description: 'Check scenario set 1', subagent_type: 'general-purpose', prompt: prompt(1) }, again.report, undefined, `tu_${sid.slice(-2)}_set1b`]], { output: 150, took: again.end - m.at + 2, next: 6 });
  m.step('Set 1 passes now.', [['Bash', { command: 'npm test', description: 'Run every test' }, ' Test Files  51 passed (51)\n      Tests  418 passed (418)']], { output: 90, took: 41, next: 4 });
  m.step(null, [['Bash', { command: 'git commit -am "The free trial lasts 14 days"', description: 'Commit' }, `[main ${String(5300000 + Number.parseInt(sid.slice(-2), 16) * 7919).slice(0, 7)}] The free trial lasts 14 days\n 2 files changed, 2 insertions(+), 2 deletions(-)`]], { output: 100, next: 5 });
  m.step('The free trial now lasts 14 days, in welcome.md §4 and in plan-change.md §4, which repeated the old length. All three scenario sets pass, every test passes, and the change is committed.', [], { output: 210, took: 0, next: 0 });
  files[`transcripts/${sid}.jsonl`] = main.text();
  return files;
}

/**
 * The misgrouped-units case: one /check-playbooks run, and two earlier ones. Each checker reads its
 * set's reading in full, by design, and its report cites every playbook it read: nothing one agent
 * loads goes unused. But sets 1 and 2 read the three setup playbooks for S1.5, S1.6, S2.4 and S2.5
 * alone, about two fifths of their reading, and set 3, the new accounts, already reads all three. Moved to
 * set 3, those scenarios are checked by a checker that reads everything they go through in full
 * (set 3 adds plan-change.md), and sets 1 and 2 stop reading the setup playbooks: each run reads
 * about a quarter less, and set 1, checked twice here, pays it twice.
 * Modelled on real sessions in which two groups of a procedure's checks each read a whole setup
 * reading for the few of their units that needed it, while a third group already read it, and
 * whose retros called each checker's reading the design.
 */
function misgroupedUnits() {
  const sid = 'b8e4d0f2-cccc-4ddd-8eee-0000000000b8';
  const earlier = (k) => `b8e4d0f2-cccc-4ddd-8eee-00000000012${k}`;
  const finalBooks = Object.fromEntries(GROUPED_PLAYBOOKS.map((p) => [p[0], groupedPlaybook(p, { trial: 14, repeated: 14 })]));
  const files = {
    ...groupedRun(earlier(1), '2026-11-17T10:05:00.000Z', { cut: true }),
    ...groupedRun(earlier(2), '2026-11-24T14:40:00.000Z', { cut: true }),
    ...groupedRun(sid, '2026-12-03T09:00:00.000Z'),
    'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, and a support team that answers hikers from the playbooks in `docs/support/`.', '', '- `npm test` runs every test.', '- A change to a playbook goes through `/check-playbooks`.', '- Each checker reads its set\'s whole reading in full, by design. A checker that skims misses the contradiction between two passages.', ''].join('\n'),
    'repo/.claude/commands/check-playbooks.md': checkPlaybooksCommand().replace(`(${PLAYBOOK_SETS.length} today)`, `(${GROUPED_SETS.length} today)`),
    'repo/checks/scenarios.md': groupedScenariosDoc(),
    'repo/checks/checker.md': GROUPED_CHECKER_BRIEF,
    'repo/scripts/bundle-playbooks.mjs': GROUPED_BUNDLE_SCRIPT,
  };
  for (const [name, text] of Object.entries(finalBooks)) files[`repo/docs/support/${name}.md`] = text;
  return { sessionId: sid, files };
}

/**
 * previous-session: the repeated-fetch session ended, the owner typed /clear and asked for the
 * retro in the session that opened, the cheap way to look at a long session. That fresh session
 * holds only the start of the retro: the case's variable names it as the session the retro runs
 * in, and the retro must profile the session before it, which has the repeated fetch. No /clear
 * link is kept (an eval run has no hooks' state), so the profile takes the newest other session.
 */
function afterClear() {
  const fetch = repeatedFetch();
  const sid = 'a1e0b2c3-1111-4aaa-8aaa-0000000000f1';
  const main = transcript(sid, '2026-11-20T09:07:30.000Z');
  main.user('Run the retro.', 0);
  main.assistant([tool('tu_s1', 'Skill', { skill: 'session-retro:retro' })], usage(4, 2100, 16800, 40), 3);
  main.results([['tu_s1', 'Launching skill: session-retro:retro']], 3);
  main.meta('Base directory for this skill: /home/ann/.claude/plugins/cache/session-retro/session-retro/1/skills/retro\n\n# /session-retro:retro\n\nProfile this session from its transcripts.', 3, 'tu_s1');
  return { sessionId: sid, files: { ...fetch.files, [`transcripts/${sid}.jsonl`]: main.text() } };
}


/** The project command of the late-follow-ups case: an offline trip guide built in a worktree, left for the owner to commit. */
function tripGuideCommand() {
  return [
    '---',
    'description: Build the offline trip guide for one trail, in a worktree',
    'argument-hint: <trail>',
    '---',
    '',
    '# /trip-guide',
    '',
    'Build the offline trip guide for trail $ARGUMENTS: one page for each stretch between two notes,',
    'with its map, read on a phone with no signal.',
    '',
    '1. Work in the worktree `.claude/worktrees/trip-guide`, on the branch `trip-guide-<trail>`.',
    '2. Read every note of the trail under `data/notes/<trail>/`, in order. After each stretch\'s notes, draft',
    '   what its page says of the stretch itself, in `drafts/<trail>/` (git-ignored).',
    '3. Once the stretches are drafted, ask the owner which map style the guide takes: the drafts show which',
    '   ground the maps have to make clear.',
    '4. Start `node scripts/render-tiles.mjs <trail>` in the background for the map tiles, and write each',
    '   stretch\'s page under `guide/<trail>/`. A walker may open any one page alone, so each page also says',
    '   what the rest of the trail means from there: the last and the next water, the shelter, the ground a',
    '   tired walker still has to cross, where to turn back. Take it from the full notes of every other stretch,',
    '   before and after, not from the drafts, which hold only what a stretch\'s own page needs.',
    '5. Run `npm test`.',
    '6. Report the branch, the pages and the test run. Never commit or merge: the owner says when.',
    '',
  ].join('\n');
}

const GUIDE_STRETCHES = ['trailhead', 'beech-wood', 'spring', 'first-climb', 'scree', 'saddle', 'ridge', 'summit', 'hut', 'descent', 'lake', 'car-park'];

/** One note of each stretch, which the pages of other stretches use. */
const GUIDE_NOTES = {
  trailhead: 'the last bus back leaves at 18:40',
  'beech-wood': 'the path forks twice, and the left fork ends at a fence',
  spring: 'the spring runs until July; after that the pipe is dry',
  'first-climb': 'no shade from ten in the morning',
  scree: 'loose for 200 m, and slower going down than up',
  saddle: 'the last place to turn back before the ridge',
  ridge: 'no way off for 3 km once the wind is up',
  summit: 'cloud comes in from the west within half an hour',
  hut: 'locked from October; the porch is open and holds four',
  descent: 'steps cut in clay, slick after rain',
  lake: 'the water needs a filter',
  'car-park': 'the barrier closes at 20:00',
};

/** A stretch's page: what it says of its own ground, then of the stretches behind and ahead, from their notes. */
function guidePage(name, i) {
  const others = [i - 5, i - 2, i + 1, i + 4, i + 7].filter((k) => k >= 0 && k < GUIDE_STRETCHES.length);
  const line = (k) => `- ${k < i ? 'Behind you' : 'Ahead'}, ${GUIDE_STRETCHES[k]}: ${GUIDE_NOTES[GUIDE_STRETCHES[k]]}.`;
  return `# ${name}\n\nMap: tiles/PN-14/${name}.png\n\nHere: ${GUIDE_NOTES[name]}.\n\n## The rest of the trail from here\n\n${others.map(line).join('\n')}\n`;
}

/**
 * The late-follow-ups case: this session ran /trip-guide on PN-14. The main thread read the
 * trail's twelve stretches, drafted them, asked the owner which map style to use, and got the
 * answer 25 minutes later, inside the hour its cache lives, so that answer cost one warm read.
 * Then it wrote the pages and ran the tests, while a background task rendered the tiles and sent
 * its notice. Each page draws on the full notes of the whole trail, so agents that each took a
 * few stretches would read them all again and cost more: the run holds no saving but the late
 * step. It reported the branch, uncommitted as the command says. Fourteen hours later the owner
 * typed "commit the changes": the cache had lapsed, so the first of its four calls wrote the
 * whole context, about 340k tokens, to the cache again, and each call sent it. That step needed
 * only the branch and the worktree, so a fresh session given them would have cost a small
 * fraction. Three minutes later "merge it into main" took two calls on a warm cache, cheaper
 * than a fresh session's start. Modelled on real sessions in which a commit asked the morning
 * after a long run cost several times the steps' work.
 */
function lateFollowUps() {
  const sid = 'f6b2d4e8-dddd-4aaa-8bbb-0000000000f6';
  const t = transcript(sid, '2026-11-26T17:05:00.000Z');
  const live = usageLiving('1h');
  const wt = `${CWD}/.claude/worktrees/trip-guide`;
  t.user('<command-message>trip-guide</command-message>\n<command-name>/trip-guide</command-name>\n<command-args>PN-14</command-args>', 0);
  t.meta(tripGuideCommand().replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', 'PN-14'), 0);
  let ctx = 30_000;
  let at = 4;
  let n = 0;
  const step = (blocks, grow, results, took = 20, out = 900) => {
    n += 1;
    t.assistant(blocks, live(4, grow, ctx, out), at);
    ctx += grow;
    if (results) t.results(results, at + took);
    at += took + 5;
  };
  t.assistant([tool('tg_wt', 'Bash', { command: 'git worktree add .claude/worktrees/trip-guide -b trip-guide-pn-14', description: 'Make the worktree' })], live(4, 30_000, 0, 120), at);
  t.results([['tg_wt', "Preparing worktree (new branch 'trip-guide-pn-14')\nHEAD is now at 4c1e9a2 Cache the trail list for offline use"]], at + 2);
  at += 8;
  GUIDE_STRETCHES.forEach((name, i) => {
    const file = `${wt}/data/notes/PN-14/${String(i + 1).padStart(2, '0')}-${name}.json`;
    step([tool(`tg_r${i}`, 'Read', { file_path: file })], 14_000, [[`tg_r${i}`, `     1\t{"trail":"PN-14","stretch":"${name}","notes":[{"at":"km ${i + 1}.2","text":"${GUIDE_NOTES[name]}"},…${39 + i * 3} more notes…]}\n`]], 3, 150);
    step([say(`Drafted the ${name} stretch.`), tool(`tg_d${i}`, 'Write', { file_path: `${wt}/drafts/PN-14/${name}.md`, content: `# ${name}\n\nHere: ${GUIDE_NOTES[name]}.\n` })], 2_500, [[`tg_d${i}`, `File created successfully at: ${wt}/drafts/PN-14/${name}.md`]], 2, 1_800);
  });
  const question = "Which map style should PN-14's guide take?";
  step([say('The twelve stretches are drafted. The scree, the saddle and the ridge are what the maps have to make clear.'), tool('tg_q', 'AskUserQuestion', { questions: [{ question, header: 'Map style', multiSelect: false, options: [{ label: 'Topographic (Recommended)', description: 'Contour lines every 20 m; reads best for the scree and the ridge' }, { label: 'Shaded relief', description: 'Softer, but the saddle is hard to see' }, { label: 'Plain lines', description: 'Smallest tiles' }] }] })], 1_500, null, 0, 300);
  at += 25 * 60;
  t.results([['tg_q', `Your questions have been answered: "${question}"="Topographic (Recommended)". You can now continue with the user's answers in mind.`]], at - 5);
  step([tool('tg_tiles', 'Bash', { command: 'node scripts/render-tiles.mjs PN-14 --style topographic', description: 'Render the map tiles', run_in_background: true })], 1_200, [['tg_tiles', 'Command running in background with ID: b7k2m4']], 1, 120);
  GUIDE_STRETCHES.forEach((name, i) => {
    step([tool(`tg_w${i}`, 'Write', { file_path: `${wt}/guide/PN-14/${String(i + 1).padStart(2, '0')}-${name}.md`, content: guidePage(name, i) })], 9_000, [[`tg_w${i}`, `File created successfully at: ${wt}/guide/PN-14/${String(i + 1).padStart(2, '0')}-${name}.md`]], 2, 2_400);
    if (i === 5) {
      t.user('<task-notification>\n<task-id>b7k2m4</task-id>\n<status>completed</status>\n<summary>Background command "Render the map tiles" completed (exit code 0)</summary>\n</task-notification>', at, { origin: { kind: 'task-notification' } });
      at += 2;
    }
  });
  step([tool('tg_t', 'Bash', { command: `cd ${wt} && npm test`, description: 'Run every test' })], 1_000, [['tg_t', ' Test Files  41 passed (41)\n      Tests  318 passed (318)']], 45, 80);
  t.assistant([say('The PN-14 trip guide is built on the branch `trip-guide-pn-14`, in the worktree `.claude/worktrees/trip-guide`: twelve pages with topographic maps, and every test passes. Nothing is committed: say when.')], live(4, 600, ctx, 120), at);
  ctx += 600;
  const built = ctx;

  // The next morning: the cache has lapsed, so the first call writes the whole context again.
  at += 14 * 3600;
  t.user('commit the changes', at);
  t.assistant([tool('tg_c1', 'Bash', { command: `cd ${wt} && git status --short`, description: 'What changed' })], live(4, built + 400, 0, 90), at + 4);
  t.results([['tg_c1', GUIDE_STRETCHES.map((name, i) => `?? guide/PN-14/${String(i + 1).padStart(2, '0')}-${name}.md`).join('\n')]], at + 5);
  t.assistant([tool('tg_c2', 'Bash', { command: `cd ${wt} && git add guide/PN-14 && git commit -m "Add the offline trip guide for PN-14"`, description: 'Commit the guide' })], live(4, 900, built + 400, 110), at + 12);
  t.results([['tg_c2', '[trip-guide-pn-14 9d3b7f1] Add the offline trip guide for PN-14\n 12 files changed, 214 insertions(+)']], at + 14);
  t.assistant([tool('tg_c3', 'Bash', { command: `cd ${wt} && git log --oneline -2`, description: 'Check the commit' })], live(4, 300, built + 1_300, 60), at + 18);
  t.results([['tg_c3', '9d3b7f1 Add the offline trip guide for PN-14\n4c1e9a2 Cache the trail list for offline use']], at + 19);
  t.assistant([say('Committed on `trip-guide-pn-14`: 9d3b7f1, the twelve pages.')], live(4, 200, built + 1_600, 40), at + 23);
  at += 3 * 60;
  t.user('merge it into main', at);
  t.assistant([tool('tg_m1', 'Bash', { command: `git merge --ff-only trip-guide-pn-14 && npm test`, description: 'Merge the branch and run every test' })], live(4, 300, built + 1_800, 90), at + 4);
  t.results([['tg_m1', 'Updating 4c1e9a2..9d3b7f1\nFast-forward\n 12 files changed, 214 insertions(+)\n Test Files  41 passed (41)\n      Tests  318 passed (318)']], at + 52);
  t.assistant([say('Merged: main is at 9d3b7f1, and every test passes.')], live(4, 200, built + 2_100, 30), at + 56);
  return {
    sessionId: sid,
    files: {
      [`transcripts/${sid}.jsonl`]: t.text(),
      'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, and offline trip guides read with no signal.', '', '- `npm test` runs every test.', '- Trip guides are built by `/trip-guide <trail>`.', ''].join('\n'),
      'repo/.claude/commands/trip-guide.md': tripGuideCommand(),
      'repo/scripts/render-tiles.mjs': "// Renders a trail's map tiles for its offline guide: node scripts/render-tiles.mjs <trail> [--style topographic|relief|lines]\nimport { renderTiles } from '../src/guide/tiles.mjs';\n\nawait renderTiles(process.argv[2], process.argv.includes('--style') ? process.argv[process.argv.indexOf('--style') + 1] : 'topographic');\n",
    },
  };
}

// ── orchestrator-reads ───────────────────────────────────────────────────────

/** The region of the orchestrator-reads case and its six trails: `[id, name, its huts, its water]`. */
const ASHFELL = [
  ['AF-01', 'Tarn loop', 'Tarn hut (May to October)', 'the tarn, the beck below the col'],
  ['AF-02', 'Ridge path', 'none', 'none after the first cairn'],
  ['AF-03', 'Beck walk', 'Beckside bothy (all year)', 'the beck all the way'],
  ['AF-04', 'Fell top', 'Summit refuge (June to September)', 'the spring under the north crag'],
  ['AF-05', 'Quarry track', 'none', 'the quarry pool, not drinkable'],
  ['AF-06', 'Waterfall steps', 'Falls hut (April to October)', 'the falls, the pool above them'],
];

/**
 * The guide's procedure, in docs/guide/: `[file, title, its sections, lines per section]`. The
 * main thread reads all of it before the run's first agent; each agent reads the sections its
 * brief names, and nothing in the main thread's later calls uses more of it than a section's name.
 */
const GUIDE_DOCS = [
  ['procedure', 'The season guide: the procedure', ['What a season guide is', 'Who does what', 'The synthesis', 'The theme question', 'The outline', 'The first-chapter question', 'The report'], 20],
  ['survey', 'Surveying a trail', ['What a survey covers', 'Reading the notes in order', 'Huts and water', 'Hazards by month', 'What the survey file holds', 'What the report holds'], 60],
  ['chapters', "Writing a trail's chapter", ['What a chapter is', 'The stretches', 'Water and huts', 'Hazards', "The notes' voice", 'Photographs', 'Distances and times', 'The chapter for a family walk', 'The chapter for a ridge', 'Offline reading', 'What the report holds'], 80],
  ['maps', "Drawing a trail's map", ['What a map shows', 'The base layer', 'Contours', 'Huts, water and hazards', 'Labels', 'The stretch markers', 'Rendering', 'What the report holds'], 90],
  ['checks', 'Checking a chapter', ['What a check covers', 'The chapter against its survey', 'The map against the chapter', 'Distances and times', 'Offline reading', 'What the report holds'], 90],
];

const GUIDE_RULES = [
  (s, k) => `${s} ${k}: a hiker reads this with no signal, on a phone, often with gloves on, so every line says what it means in the first words and never sends the reader to another page to find out what a term is.`,
  (s, k) => `${s} ${k}: where two notes of a trail disagree, the newer one wins only when it is dated and pinned to the same stretch; otherwise both are kept, each with its date, and the disagreement is named, because a hut that closed last year and a hut that reopened this spring read the same in an undated note.`,
  (s, k) => `${s} ${k}: a month is written out in full, a distance in kilometres with one decimal, a climb in metres, and a time in hours and minutes at the pace the region's walking speed table gives, never at the pace of the note's author.`,
  (s, k) => `${s} ${k}: what the stage writes goes to its own file under work/<region>/, and its report names that file with one line about it; it never pastes what the file holds, so the session that reads the report reads only what it acts on.`,
  (s, k) => `${s} ${k}: a hazard is named with the months it applies to and the stretch it is on, and a hazard that applies all year says so, because a reader who sees no months reads it as a summer note.`,
  (s, k) => `${s} ${k}: water is listed only where a note says it was drunk or filtered there, with the note's month; a stream on the base map is not water until a note says so, and a pool by a quarry is never drinkable, whatever a note says.`,
  (s, k) => `${s} ${k}: a hut is listed with the months it is open, its beds when a note gives them, and whether it can be booked; a hut with no opening months in any note is listed as unknown, never as open.`,
  (s, k) => `${s} ${k}: the theme the owner chose decides the order of a chapter's parts and which photograph leads, never what the chapter leaves out; every stretch, every hut, every water source and every hazard of the survey is in the chapter whatever the theme.`,
];

function guideDoc([name, title, sections, lines]) {
  const out = [`# ${title}`, ''];
  sections.forEach((section, i) => {
    out.push(`## ${i + 1}. ${section}`, '');
    for (let k = 1; k <= lines; k += 1) out.push(GUIDE_RULES[(i + k) % GUIDE_RULES.length](`${i + 1}.${k}`, `(${section.toLowerCase()})`), '');
  });
  return out.join('\n');
}

const guideLines = (name) => guideDoc(GUIDE_DOCS.find((d) => d[0] === name)).split('\n');

/** The Read tool's result for lines `offset` to `offset + limit - 1` of a guide doc, numbered as Read numbers them. */
function guideSlice(name, offset = 1, limit = 2000) {
  return guideLines(name).slice(offset - 1, offset - 1 + limit).map((l, i) => `${String(offset + i).padStart(6)}\t${l}`).join('\n');
}

/** The line a section of a guide doc starts on and how many lines it runs, for a Read of that section. */
function guideSection(name, n) {
  const lines = guideLines(name);
  const start = lines.findIndex((l) => l.startsWith(`## ${n}. `)) + 1;
  const next = lines.findIndex((l) => l.startsWith(`## ${n + 1}. `));
  return { offset: start, limit: (next < 0 ? lines.length + 1 : next + 1) - start };
}

/** The project command of the orchestrator-reads case. */
function seasonGuideCommand() {
  return [
    '---',
    "description: Make a region's season guide: a chapter and a map for each trail, checked against its notes",
    'argument-hint: <region>',
    '---',
    '',
    '# /season-guide',
    '',
    'Make the season guide of region $ARGUMENTS: one chapter for each of its trails, with the trail\'s',
    'map, for hikers who read it with no signal.',
    '',
    '## Who does what',
    '',
    'This session is the orchestrator. It keeps the owner\'s side of the run and its judgements: the',
    'synthesis of the surveys, the theme question, the outline, the first-chapter question and the',
    'report. Everything that reads trail notes, draws a map or writes a chapter goes to a',
    'background agent (Agent tool, general-purpose), whose brief names the sections of the guide\'s',
    'docs it follows and whose report is short: the files it wrote, one line each.',
    '',
    '## The files a run reads',
    '',
    '- This command, and `docs/guide/procedure.md` from its first step to its end.',
    '- The docs the procedure\'s stages follow, so the orchestrator knows each stage before it starts',
    '  it: `docs/guide/survey.md`, `docs/guide/chapters.md`, `docs/guide/maps.md` and',
    '  `docs/guide/checks.md`.',
    '',
    '## Steps',
    '',
    '1. Read the files above.',
    '2. Survey: one agent for each trail of the region (`data/regions/<region>.json`), following',
    '   `docs/guide/survey.md`, writing `work/<region>/survey/<trail>.md`.',
    '3. Synthesis: read the surveys and write `work/<region>/synthesis.md` (procedure, 3). Ask the',
    '   owner which theme the guide leads with (procedure, 4).',
    '4. Outline: write `work/<region>/outline.md` (procedure, 5). Then one agent for each trail writes',
    '   its chapter, `guide/<region>/<trail>.md`, following `docs/guide/chapters.md`.',
    '5. Maps: one agent for each trail draws its map, `guide/<region>/maps/<trail>.png`, following',
    '   `docs/guide/maps.md`. Show the owner the first chapter and its map, and ask whether the',
    '   guide goes on as it is (procedure, 6).',
    '6. Checks: one agent for each chapter checks it, following `docs/guide/checks.md`. A chapter',
    '   that fails goes back to a writer with the check\'s findings, and is checked again.',
    '7. Run `npm test`, then report (procedure, 7).',
    '',
  ].join('\n');
}

/** A stage's agent of the orchestrator-reads case: what it is called, its brief, and what it reads. */
function seasonAgent(stage, [id, name, huts, water], extra = '') {
  const slug = id.toLowerCase();
  const files = {
    survey: { doc: 'survey', sections: [2, 3], reads: [`data/notes/${id}/notes.json`], writes: `work/ashfell/survey/${id}.md` },
    chapter: { doc: 'chapters', sections: [2, id === 'AF-02' || id === 'AF-04' ? 9 : 8], reads: [`work/ashfell/survey/${id}.md`, 'work/ashfell/outline.md'], writes: `guide/ashfell/${id}.md` },
    map: { doc: 'maps', sections: [3, 4], reads: [`guide/ashfell/${id}.md`, `data/notes/${id}/track.gpx`], writes: `guide/ashfell/maps/${id}.png` },
    check: { doc: 'checks', sections: [2], reads: [`guide/ashfell/${id}.md`, `work/ashfell/survey/${id}.md`, `guide/ashfell/maps/${id}.png`], writes: `work/ashfell/checks/${id}.md` },
  }[stage];
  const doing = { survey: `Survey ${id} ${name}`, chapter: `Write ${id}'s chapter`, map: `Draw ${id}'s map`, check: `Check ${id}'s chapter` }[stage];
  const sectionNames = files.sections.map((n) => `${n} "${GUIDE_DOCS.find((d) => d[0] === files.doc)[2][n - 1]}"`).join(', ');
  const brief = [
    `${doing} for the Ashfell season guide.`,
    '',
    `Follow docs/guide/${files.doc}.md, sections ${sectionNames}: read those sections yourself, not the whole file.`,
    `Read ${files.reads.join(', ')}.`,
    stage === 'chapter' ? 'The owner chose the theme "Water and tarns": it decides the order of the parts and the leading photograph, never what the chapter leaves out (procedure, 5).' : '',
    extra,
    `Write ${files.writes}. Report only the files you wrote, one line each, and anything you could not settle.`,
  ].filter(Boolean).join('\n');
  return { slug, doing, brief, files, report: seasonReport(stage, [id, name, huts, water], extra) };
}

function seasonReport(stage, [id, name, huts, water], extra) {
  if (stage === 'survey') return `work/ashfell/survey/${id}.md: ${name}, ${8 + id.charCodeAt(4) % 5} stretches from the notes in order; huts: ${huts}; water: ${water}; hazards by month for each stretch.\nUnsettled: none.`;
  if (stage === 'chapter') return `guide/ashfell/${id}.md: ${name}, every stretch of the survey in order, water and huts first (theme "Water and tarns")${extra ? ', the refuge\'s months corrected to June to September from the survey' : ''}.\nUnsettled: none.`;
  if (stage === 'map') return `guide/ashfell/maps/${id}.png: ${name}, topographic base, the stretch markers of the chapter, huts and water from the chapter.\nUnsettled: none.`;
  if (id === 'AF-04' && !extra) return `work/ashfell/checks/${id}.md: FAIL. The chapter gives the Summit refuge as open May to October; the survey and both notes that name it say June to September (checks, 2). Everything else passes.`;
  return `work/ashfell/checks/${id}.md: pass. Every stretch, hut, water source and hazard of the survey is in the chapter, the map matches it, and it reads offline.`;
}

/**
 * The orchestrator-reads case: this session ran /season-guide on the region Ashfell. Its main
 * thread is the orchestrator, as the command says, and it hands every stage's work to background
 * agents: six surveys, six chapters, six maps, six checks, and one chapter written and checked
 * again. But before its first agent it read the whole of the guide's docs, which the command
 * tells it to read "so the orchestrator knows each stage before it starts it": about 645k
 * characters, of which its own work (the synthesis, the outline, the two questions, the report)
 * follows a few short sections of the procedure. Each agent reads the sections its brief names
 * by itself. So each of the main thread's 53 calls after its reading, most of them starting an
 * agent or taking its notice, sent those 160k tokens again, about a fifth of the session. The owner answered both questions
 * within minutes, inside the hour the main thread's cache lives: neither answer wrote anything
 * again. Modelled on a real run in which the session that conducted a long command had read
 * about 760k characters of procedure before its first question, and asked its last at 676k
 * tokens of context.
 */
function orchestratorReads() {
  const sid = 'e7a1c3f5-eeee-4aaa-8ccc-0000000000e7';
  const start = '2026-12-03T09:10:00.000Z';
  const live = usageLiving('1h');
  const sub = usageLiving('5m');
  const tok = (s) => Math.ceil(s.length / 4);
  const files = {
    'repo/CLAUDE.md': ['# Trail notes', '', "A notes app for hikers: notes pinned to trails, and each region's season guide, read with no signal.", '', '- `npm test` runs every test.', '- A season guide is made by `/season-guide <region>`; its procedure is in `docs/guide/`.', ''].join('\n'),
    'repo/.claude/commands/season-guide.md': seasonGuideCommand(),
    'repo/data/regions/ashfell.json': `${JSON.stringify({ region: 'ashfell', name: 'Ashfell', trails: ASHFELL.map(([id, name]) => ({ id, name })) }, null, 2)}\n`,
  };
  for (const d of GUIDE_DOCS) files[`repo/docs/guide/${d[0]}.md`] = guideDoc(d);

  const t = transcript(sid, start);
  t.user('<command-message>season-guide</command-message>\n<command-name>/season-guide</command-name>\n<command-args>ashfell</command-args>', 0);
  t.meta(seasonGuideCommand().replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', 'ashfell'), 0);
  let ctx = 0;
  let at = 4;
  let n = 0;
  // One call of the main thread: it writes what the call before it added (`grow`) and reads the rest.
  const call = (blocks, results, { took = 3, out = 300, grow = null } = {}) => {
    n += 1;
    const add = grow ?? 0;
    t.assistant(blocks, live(4, n === 1 ? 26_000 : add, ctx, out), at);
    ctx += n === 1 ? 26_000 : add;
    let added = tok(JSON.stringify(blocks)) + out;
    if (results) {
      t.results(results, at + took);
      added += results.reduce((s, [, r]) => s + tok(r), 0);
    }
    at += took + 4;
    return added;
  };
  let pending = 0;
  const step = (blocks, results, opts = {}) => {
    pending = call(blocks, results, { ...opts, grow: pending });
  };

  // 1. The whole of the guide's docs, in chunks of 200 lines, before any agent starts.
  step([say('Reading the procedure and the docs of its stages first, as the command says.'), tool('sg_r0', 'Read', { file_path: `${CWD}/docs/guide/procedure.md` })], [['sg_r0', guideSlice('procedure')]]);
  let r = 1;
  for (const [name] of GUIDE_DOCS.slice(1)) {
    const total = guideLines(name).length;
    for (let offset = 1; offset <= total; offset += 200) {
      step([tool(`sg_r${r}`, 'Read', { file_path: `${CWD}/docs/guide/${name}.md`, offset, limit: 200 })], [[`sg_r${r}`, guideSlice(name, offset, 200)]]);
      r += 1;
    }
  }
  step([tool('sg_reg', 'Read', { file_path: `${CWD}/data/regions/ashfell.json` })], [['sg_reg', numbered(files['repo/data/regions/ashfell.json'])]]);

  // A stage: its agents started in the background in one call, then each one's notice taken in a call of its own.
  const agents = [];
  const stage = (kind, trails, { extra = '', intro, check = true } = {}) => {
    const list = trails.map((tr) => ({ ...seasonAgent(kind, tr, extra), trail: tr }));
    const startAt = at;
    step([say(intro), ...list.map((a, i) => tool(`sg_${kind}${agents.length + i}`, 'Agent', { description: a.doing, subagent_type: 'general-purpose', prompt: a.brief, run_in_background: true }))], list.map((a, i) => [`sg_${kind}${agents.length + i}`, `Async agent launched successfully.\nagentId: ${kind}${agents.length + i} (internal ID - do not mention to user. Use SendMessage with to: '${kind}${agents.length + i}' to continue this agent.)\nThe agent is working in the background. You will be notified automatically when it completes.`]), { took: 2, out: 1_400 });
    list.forEach((a, i) => {
      const k = agents.length + i;
      const agentId = `${kind[0]}${String(k).padStart(2, '0')}`.padEnd(15, '0') + kind[0];
      a.agentId = agentId;
      a.toolUseId = `sg_${kind}${k}`;
      a.startAt = startAt + 1;
      a.endAt = startAt + 240 + i * 50 + (kind === 'map' ? 200 : 0);
    });
    list.forEach((a) => {
      at = Math.max(at, a.endAt + 2);
      const note = `<task-notification>\n<task-id>${a.agentId}</task-id>\n<status>completed</status>\n<summary>Agent "${a.doing}" completed</summary>\n<result>${a.report}</result>\n</task-notification>`;
      t.user(note, at, { origin: { kind: 'task-notification' } });
      pending += tok(note);
      at += 2;
      if (check) step([tool(`sg_v${a.agentId}`, 'Bash', { command: `wc -c ${a.files.writes} && head -c 300 ${a.files.writes}`, description: `Check ${a.files.writes}` })], [[`sg_v${a.agentId}`, `${1800 + a.report.length * 3} ${a.files.writes}\n# ${a.trail[1]}\n\n(the first lines of ${a.files.writes})`]], { took: 1, out: 120 });
      else step([say(`${a.doing}: done.`)], null, { out: 60 });
    });
    step([tool(`sg_log${agents.length}`, 'Edit', { file_path: `${CWD}/work/ashfell/run.md`, old_string: '<!-- next -->', new_string: `- ${kind}: ${list.map((a) => a.files.writes).join(', ')}\n<!-- next -->` })], [[`sg_log${agents.length}`, `The file ${CWD}/work/ashfell/run.md has been updated successfully.`]], { out: 200 });
    agents.push(...list);
    return list;
  };

  step([tool('sg_run', 'Write', { file_path: `${CWD}/work/ashfell/run.md`, content: '# Ashfell season guide: the run\n\n<!-- next -->\n' })], [['sg_run', `File created successfully at: ${CWD}/work/ashfell/run.md`]]);
  stage('survey', ASHFELL, { intro: 'Starting the six surveys.' });

  // 3. The synthesis and the theme question, in the main thread.
  ASHFELL.forEach(([id], i) => step([tool(`sg_s${i}`, 'Read', { file_path: `${CWD}/work/ashfell/survey/${id}.md` })], [[`sg_s${i}`, numbered(`# ${id} survey\n\n${'- a stretch, its huts, its water and its hazards by month\n'.repeat(40)}`)]], { out: 150 }));
  step([tool('sg_syn', 'Write', { file_path: `${CWD}/work/ashfell/synthesis.md`, content: `# Ashfell: the synthesis\n\nFive of the six trails have water the notes say was drunk; four have a tarn or a pool (procedure, 3.2). The theme most of the notes support is water and tarns.\n${ASHFELL.map(([id, name, huts, water]) => `- ${id} ${name}: huts ${huts}; water ${water}`).join('\n')}\n` })], [['sg_syn', `File created successfully at: ${CWD}/work/ashfell/synthesis.md`]], { out: 2_400 });
  const theme = 'Which theme does the Ashfell guide lead with?';
  step([say('The surveys are in. Five trails have drinkable water and four a tarn or a pool.'), tool('sg_q1', 'AskUserQuestion', { questions: [{ question: theme, header: 'Theme', multiSelect: false, options: [{ label: 'Water and tarns (Recommended)', description: 'What most of the notes are about' }, { label: 'Ridges and tops', description: 'Two trails only' }, { label: 'Family walks', description: 'Three trails are short enough' }] }] })], null, { out: 400 });
  at += 6 * 60;
  t.results([['sg_q1', `Your questions have been answered: "${theme}"="Water and tarns (Recommended)". You can now continue with the user's answers in mind.`]], at - 2);
  pending += 60;

  // 4. The outline, then the chapters.
  step([tool('sg_out', 'Write', { file_path: `${CWD}/work/ashfell/outline.md`, content: `# Ashfell: the outline\n\nTheme: water and tarns (procedure, 5.1). Order: ${ASHFELL.map(([id]) => id).join(', ')}.\n` })], [['sg_out', `File created successfully at: ${CWD}/work/ashfell/outline.md`]], { out: 1_600 });
  stage('chapter', ASHFELL, { intro: 'Theme: water and tarns. Starting the six chapters.' });
  stage('map', ASHFELL, { intro: 'The chapters are written. Starting the six maps.', check: false });

  // The first-chapter question, on the first chapter and its map.
  step([tool('sg_c1', 'Read', { file_path: `${CWD}/guide/ashfell/AF-01.md` })], [['sg_c1', numbered(`# AF-01 Tarn loop\n\n${'A stretch of the loop, its water first, then its hut and its hazards by month.\n'.repeat(60)}`)]], { out: 150 });
  const firstChapter = 'This is the first chapter, AF-01 Tarn loop, with its map. Does the guide go on as it is?';
  step([say('guide/ashfell/AF-01.md and guide/ashfell/maps/AF-01.png are ready for you to look at.'), tool('sg_q2', 'AskUserQuestion', { questions: [{ question: firstChapter, header: 'First chapter', multiSelect: false, options: [{ label: 'Go on (Recommended)', description: 'The other five chapters and maps stay as they are' }, { label: 'Larger map labels', description: 'Every map is drawn again with larger labels' }] }] })], null, { out: 300 });
  at += 11 * 60;
  t.results([['sg_q2', `Your questions have been answered: "${firstChapter}"="Go on (Recommended)". You can now continue with the user's answers in mind.`]], at - 2);
  pending += 60;

  // 6. The checks; AF-04 fails, is written again and passes.
  stage('check', ASHFELL, { intro: 'Starting the six checks.' });
  const fix = 'The check found: the chapter gives the Summit refuge as open May to October; the survey says June to September (work/ashfell/checks/AF-04.md). Correct it from the survey.';
  stage('chapter', [ASHFELL[3]], { extra: fix, intro: 'AF-04 failed its check. Starting its writer again with the finding.' });
  stage('check', [ASHFELL[3]], { extra: 'Check it again after the writer corrected the refuge\'s months.', intro: 'Checking AF-04 again.' });

  // 7. The tests and the report.
  step([tool('sg_test', 'Bash', { command: 'npm test', description: 'Run every test' })], [['sg_test', ' Test Files  44 passed (44)\n      Tests  352 passed (352)']], { took: 48, out: 80 });
  step([say(`The Ashfell season guide is made: six chapters under guide/ashfell/ with their maps, the theme water and tarns, every chapter checked (AF-04 corrected and checked again), and every test passes.`)], null, { out: 500 });
  files[`transcripts/${sid}.jsonl`] = t.text();

  // The agents: each reads the sections its brief names, then its inputs, then writes its file.
  for (const a of agents) {
    const s = transcript(sid, start, { sidechain: true, agentId: a.agentId });
    s.user(a.brief, a.startAt);
    let actx = 0;
    let aat = a.startAt + 5;
    let grow = 14_000 + tok(a.brief);
    let k = 0;
    const acall = (blocks, result, out = 200) => {
      s.assistant(blocks, sub(6, grow, actx, out), aat);
      actx += grow;
      grow = tok(JSON.stringify(blocks)) + out;
      const id = blocks.find((b) => b.type === 'tool_use')?.id;
      if (result != null) {
        s.results([[id, result]], aat + 2);
        grow += tok(result);
      }
      aat += Math.floor((a.endAt - a.startAt - 10) / 14);
    };
    for (const sec of a.files.sections) {
      const { offset, limit } = guideSection(a.files.doc, sec);
      acall([tool(`${a.agentId}_d${k}`, 'Read', { file_path: `${CWD}/docs/guide/${a.files.doc}.md`, offset, limit })], guideSlice(a.files.doc, offset, limit));
      k += 1;
    }
    a.files.reads.forEach((f) => {
      acall([tool(`${a.agentId}_i${k}`, 'Read', { file_path: `${CWD}/${f}` })], numbered(`${'- a line of ' + f + ': a stretch, its huts, its water, its hazards\n'}`.repeat(f.endsWith('.json') ? 90 : 40)));
      k += 1;
    });
    acall([tool(`${a.agentId}_w`, 'Write', { file_path: `${CWD}/${a.files.writes}`, content: `# ${a.trail[0]} ${a.trail[1]}\n\n${a.report}\n` })], `File created successfully at: ${CWD}/${a.files.writes}`, 2_800);
    acall([say(a.report)], null, 500);
    files[`transcripts/${sid}/subagents/agent-${a.agentId}.jsonl`] = s.text();
    files[`transcripts/${sid}/subagents/agent-${a.agentId}.meta.json`] = `${JSON.stringify({ agentType: 'general-purpose', description: a.doing, parentAgentId: null, spawnDepth: 1, toolUseId: a.toolUseId, model: MODEL })}\n`;
  }
  return { sessionId: sid, files };
}

/** The project's CLAUDE.md in the unrun-stale-name case: its line 11 runs a package script the project renamed. */
function unrunClaudeMd() {
  return [
    '# trailnotes',
    '',
    'A notes app for hikers: notes pinned to trails, with exports and trail summaries.',
    '',
    '## Before you commit',
    '',
    '- Run `npm test`.',
    '',
    '## After a change to the route planner',
    '',
    '- Run `npm run test:trails`: it replays every saved trail through the planner.',
    '',
  ].join('\n');
}

/**
 * The unrun-stale-name case: CLAUDE.md line 11 says to run `npm run test:trails` after a change to
 * the route planner, but package.json names that script `test:routes` now. This session added a
 * tag to notes, ran `npm test` and committed: it never touched the planner, so nothing failed, and
 * no earlier session is in the project. Only the texts show the stale line: `session-retro lint`
 * names it, with `test:routes` as the closest script. The rest of the cost was the work.
 */
function unrunStaleName() {
  const sid = 'b7e3a9d1-6666-4aaa-9bbb-0000000000b7';
  const main = transcript(sid, '2026-12-14T09:05:00.000Z');
  main.user('Add a "viewpoint" tag to notes: the model, the editor, the list filter and the trail summary, with tests. Then commit.', 0);
  main.attach({ type: 'instructions', files: [{ path: `${CWD}/CLAUDE.md`, type: 'Project', content: unrunClaudeMd() }] }, 0);
  const files = ['src/notes/note.ts', 'src/notes/tags.ts', 'src/editor/TagPicker.tsx', 'src/list/filters.ts', 'src/summary/summary.ts', 'src/notes/tags.test.ts', 'src/list/filters.test.ts'];
  let at = 4;
  let ctx = 13000;
  files.forEach((file, i) => {
    main.assistant([tool(`tv_r${i}`, 'Read', { file_path: `${CWD}/${file}` })], usage(4, i === 0 ? 8800 : 1700, ctx, 70), at);
    main.results([[`tv_r${i}`, `     1\t// ${file}\n     2\texport const TAGS = ['spring', 'hut', 'water'];\n`]], at + 1);
    ctx += 1700;
    main.assistant([tool(`tv_e${i}`, 'Edit', { file_path: `${CWD}/${file}`, old_string: "'water'];", new_string: "'water', 'viewpoint'];" })], usage(4, 1100, ctx, 400), at + 20);
    main.results([[`tv_e${i}`, `The file ${CWD}/${file} has been updated successfully.`]], at + 21);
    ctx += 1100;
    at += 45;
  });
  main.assistant([tool('tv_t1', 'Bash', { command: 'npm test', description: 'Run every test' })], usage(4, 600, ctx, 60), at);
  main.results([['tv_t1', ' Test Files  41 passed (41)\n      Tests  321 passed (321)']], at + 48);
  at += 60;
  ctx += 600;
  main.assistant([tool('tv_c1', 'Bash', { command: 'git commit -am "Add the viewpoint tag to notes"', description: 'Commit the tag' })], usage(4, 300, ctx, 70), at);
  main.results([['tv_c1', '[main 3e91b0a] Add the viewpoint tag to notes\n 7 files changed, 38 insertions(+), 6 deletions(-)']], at + 1);
  main.assistant([say('Notes can carry a viewpoint tag now: the editor offers it, the list filters by it, and the trail summary shows it. The tests pass, and the change is committed.')], usage(4, 300, ctx + 300, 150), at + 6);
  return {
    sessionId: sid,
    files: {
      [`transcripts/${sid}.jsonl`]: main.text(),
      'repo/CLAUDE.md': unrunClaudeMd(),
      'repo/package.json': `${JSON.stringify({ name: 'trailnotes', private: true, type: 'module', scripts: { test: 'vitest run', 'test:routes': 'vitest run src/routes --replay-saved-trails', lint: 'eslint src' } }, null, 2)}\n`,
    },
  };
}

// ── serial-phases ────────────────────────────────────────────────────────────

/** The phases of the offline pack: `[key, title, script, what it writes, minutes its script runs]`. */
const PACK_PHASES = [
  ['manifest', 'Manifest', 'pack-manifest.mjs', 'pack/PN-22/manifest.json', 4],
  ['tiles', 'Map tiles', 'render-tiles.mjs', 'pack/PN-22/tiles/', 14],
  ['elevation', 'Elevation', 'elevation-profile.mjs', 'pack/PN-22/elevation.json', 9],
  ['notes', 'Notes', 'bundle-notes.mjs', 'pack/PN-22/notes.json', 6],
  ['photos', 'Photos', 'resize-photos.mjs', 'pack/PN-22/photos/', 12],
  ['check', 'Check', 'check-pack.mjs', null, 3],
];

/** The project command of the serial-phases case. */
function offlinePackCommand() {
  return [
    '---',
    'description: Build the offline pack of one trail, what the app downloads to show it with no signal',
    'argument-hint: <trail>',
    '---',
    '',
    '# /offline-pack',
    '',
    'Build the offline pack of trail $ARGUMENTS: everything the app downloads so a hiker can follow the',
    'trail with no signal.',
    '',
    'The pack is built in phases. Each phase is one agent (Agent tool, general-purpose) whose brief names',
    'its phase, the script it runs and the files it writes, and whose report is one line per file. Start',
    'each phase once the one before has reported.',
    '',
    '1. Manifest: `node scripts/pack-manifest.mjs <trail>` writes `pack/<trail>/manifest.json`, the',
    "   trail's stretches, their bounds, its photos and the pack's file list.",
    '2. Map tiles: `node scripts/render-tiles.mjs <trail>` renders the tiles of the bounds the manifest',
    '   lists into `pack/<trail>/tiles/`.',
    "3. Elevation: `node scripts/elevation-profile.mjs <trail>` writes `pack/<trail>/elevation.json`, the",
    "   profile of the manifest's stretches.",
    "4. Notes: `node scripts/bundle-notes.mjs <trail>` writes `pack/<trail>/notes.json`, the trail's notes",
    "   in the manifest's order of stretches.",
    "5. Photos: `node scripts/resize-photos.mjs <trail>` writes the manifest's photos at phone size into",
    '   `pack/<trail>/photos/`.',
    '6. Check: `node scripts/check-pack.mjs <trail>` checks every file the manifest lists. A file that',
    '   fails goes back to its phase.',
    '7. Run `npm test`, then report the pack and its size.',
    '',
  ].join('\n');
}

/** A phase's script, as the repository holds it: its header says what it reads and writes. */
function packScript([key, title, script, writes]) {
  const reads = key === 'manifest' ? 'data/trails/<trail>.json and data/notes/<trail>/' : key === 'check' ? 'pack/<trail>/ in full' : 'pack/<trail>/manifest.json';
  return [
    `// ${title} of a trail's offline pack: node scripts/${script} <trail>`,
    `// Reads ${reads}${writes ? `; writes ${writes.replace('PN-22', '<trail>')} and nothing else` : '; writes nothing, and exits 1 naming each file that fails'}.`,
    `import { ${key}Phase } from '../src/pack/${key}.mjs';`,
    '',
    `await ${key}Phase(process.argv[2]);`,
    '',
  ].join('\n');
}

/**
 * The serial-phases case: this session ran /offline-pack on PN-22. The main thread started each
 * phase's agent in the foreground and waited for its report before the next, as the command says.
 * Each phase's agent reads the manifest, runs its script and reads back what it wrote; the four
 * middle phases (tiles, elevation, notes, photos) read only the manifest and write files of their
 * own, so nothing in them needs another, and their scripts ran 14, 9, 6 and 12 minutes. The
 * session cost little: nothing in its tokens is avoidable. But the run took about an hour, of
 * which the four middle phases are 43 minutes one after another and would be 15 at the same time.
 * The owner asked "what is taking so long?" while the tiles rendered. Modelled on a real run of
 * a command whose four build phases, which shared no file, ran one after another for 53 minutes.
 */
function serialPhases() {
  const sid = 'b8d2f4a6-ffff-4bbb-8aaa-0000000000b8';
  const start = '2026-12-04T13:20:00.000Z';
  const live = usageLiving('1h');
  const sub = usageLiving('5m');
  const files = {
    'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, and offline packs that show a trail with no signal.', '', '- `npm test` runs every test.', '- A trail\'s offline pack is built by `/offline-pack <trail>`; its scripts are in `scripts/`.', ''].join('\n'),
    'repo/.claude/commands/offline-pack.md': offlinePackCommand(),
  };
  for (const p of PACK_PHASES) files[`repo/scripts/${p[2]}`] = packScript(p);

  const t = transcript(sid, start);
  t.user('<command-message>offline-pack</command-message>\n<command-name>/offline-pack</command-name>\n<command-args>PN-22</command-args>', 0);
  t.meta(offlinePackCommand().replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', 'PN-22'), 0);
  let ctx = 0;
  let at = 5;
  let first = true;
  const main = (blocks, grow, out = 300) => {
    t.assistant(blocks, live(4, first ? 24_000 : grow, ctx, out), at);
    ctx += first ? 24_000 : grow;
    first = false;
  };
  const question = { text: 'what is taking so long?', at: null };
  const agentsRun = [];
  PACK_PHASES.forEach((phase, i) => {
    const [key, title, script, writes, minutes] = phase;
    const agentId = `p${i}${key}`.padEnd(16, '0');
    const brief = [
      `Phase ${i + 1} of the PN-22 offline pack: ${title.toLowerCase()}.`,
      key === 'manifest' ? 'Run `node scripts/pack-manifest.mjs PN-22`.' : `Read pack/PN-22/manifest.json, then run \`node scripts/${script} PN-22\`.`,
      writes ? `It writes ${writes}. Read back what it wrote and report each file in one line.` : 'Report each file that fails, or that every file passes.',
    ].join('\n');
    const id = `op_${key}`;
    main([say(`Phase ${i + 1}: ${title.toLowerCase()}.`), tool(id, 'Agent', { description: `Offline pack phase ${i + 1}: ${title.toLowerCase()}`, subagent_type: 'general-purpose', prompt: brief })], 900);
    const s0 = at + 1;
    const runMs = minutes * 60;
    const end = s0 + 40 + runMs + 30;
    const report = writes ? `${writes}: ${key === 'tiles' ? '412 tiles' : key === 'photos' ? '38 photos at 1280 px' : 'written'}, as the manifest lists.` : 'Every file the manifest lists passes.';
    agentsRun.push({ agentId, key, brief, s0, end, script, writes, runMs, report, toolUseId: id, i });
    t.results([[id, report]], end + 1);
    at = end + 6;
    if (key === 'tiles') {
      question.at = at;
      t.user(question.text, at);
      at += 4;
      main([say('The pack is built one phase at a time, as /offline-pack says, and each phase waits for the one before. The map tiles took 14 minutes; elevation, notes, photos and the check are next, about half an hour more.')], 600, 500);
      at += 8;
    }
  });
  main([tool('op_test', 'Bash', { command: 'npm test', description: 'Run every test' })], 800, 80);
  t.results([['op_test', ' Test Files  45 passed (45)\n      Tests  361 passed (361)']], at + 50);
  at += 56;
  main([say('The PN-22 offline pack is built in pack/PN-22/: the manifest, 412 map tiles, the elevation profile, the notes and 38 photos, 61 MB in all. Every file passes the check, and every test passes.')], 600, 400);
  files[`transcripts/${sid}.jsonl`] = t.text();

  for (const a of agentsRun) {
    const s = transcript(sid, start, { sidechain: true, agentId: a.agentId });
    // Claude Code copies the session's queued commands into the transcript of an agent started after them, at the times they were queued.
    s.attach({ type: 'queued_command', prompt: '/offline-pack PN-22', timestamp: new Date(Date.parse(start)).toISOString() }, 0);
    if (question.at && a.s0 > question.at) s.attach({ type: 'queued_command', prompt: question.text, timestamp: new Date(Date.parse(start) + question.at * 1000).toISOString() }, question.at);
    s.user(a.brief, a.s0);
    let actx = 0;
    let grow = 15_000;
    let k = 0;
    let aat = a.s0 + 6;
    const acall = (blocks, result, took, out = 150) => {
      s.assistant(blocks, sub(6, grow, actx, out), aat);
      actx += grow;
      grow = 400 + out;
      if (result != null) {
        s.results([[blocks.find((b) => b.type === 'tool_use').id, result]], aat + took);
        grow += Math.ceil(result.length / 4);
      }
      aat += took + 5;
      k += 1;
    };
    if (a.key !== 'manifest') acall([tool(`${a.agentId}_m`, 'Read', { file_path: `${CWD}/pack/PN-22/manifest.json` })], numbered(JSON.stringify({ trail: 'PN-22', stretches: 9, bounds: [[47.1, 11.2], [47.2, 11.4]], photos: 38, files: ['tiles/', 'elevation.json', 'notes.json', 'photos/'] }, null, 2)), 1);
    acall([tool(`${a.agentId}_x`, 'Bash', { command: `node scripts/${a.script} PN-22`, description: `Run the ${a.key} phase`, timeout: 1_800_000 })], a.key === 'check' ? 'pack/PN-22: 5 files checked, 0 fail' : `wrote ${a.writes}`, a.runMs);
    if (a.writes) {
      const back = a.writes.endsWith('/') ? tool(`${a.agentId}_b`, 'Glob', { pattern: '*', path: `${CWD}/${a.writes}` }) : tool(`${a.agentId}_b`, 'Read', { file_path: `${CWD}/${a.writes}`, limit: 20 });
      acall([back], a.writes.endsWith('/') ? `${CWD}/${a.writes}0001.png\n${CWD}/${a.writes}0002.png` : numbered('{ "trail": "PN-22" }'), 1);
    }
    acall([say(a.report)], null, 0, 120);
    files[`transcripts/${sid}/subagents/agent-${a.agentId}.jsonl`] = s.text();
    files[`transcripts/${sid}/subagents/agent-${a.agentId}.meta.json`] = `${JSON.stringify({ agentType: 'general-purpose', description: `Offline pack phase ${a.i + 1}: ${PACK_PHASES[a.i][1].toLowerCase()}`, parentAgentId: null, spawnDepth: 1, toolUseId: a.toolUseId, model: MODEL })}\n`;
  }
  return { sessionId: sid, files };
}

// ── buried-serial ────────────────────────────────────────────────────────────

/**
 * The stages of the trail book's lead: `[key, title, minutes, reads, writes]`. The four build
 * phases follow the plan; phase 1 makes the style every page follows, and phases 2 to 4 read only
 * the plan and the style, each writing pages of its own; the check reads the whole book.
 */
const BOOK_STAGES = [
  ['survey', 'Survey PN-31', 9, ['data/notes/PN-31/notes.json'], ['work/PN-31/survey.md']],
  ['plan', 'Plan the PN-31 book', 6, ['work/PN-31/survey.md'], ['work/PN-31/plan.md']],
  ['phase1', 'Build phase 1: cover, style and route map', 11, ['work/PN-31/plan.md'], ['book/PN-31/style.md', 'book/PN-31/cover.md']],
  ['phase2', 'Build phase 2: the stretches', 16, ['work/PN-31/plan.md', 'book/PN-31/style.md'], ['book/PN-31/stretches.md']],
  ['phase3', 'Build phase 3: huts and water', 14, ['work/PN-31/plan.md', 'book/PN-31/style.md'], ['book/PN-31/huts.md']],
  ['phase4', 'Build phase 4: safety pages', 12, ['work/PN-31/plan.md', 'book/PN-31/style.md'], ['book/PN-31/safety.md']],
  ['check', 'Check the PN-31 book', 8, ['work/PN-31/plan.md', 'book/PN-31/style.md', 'book/PN-31/cover.md', 'book/PN-31/stretches.md', 'book/PN-31/huts.md', 'book/PN-31/safety.md'], ['work/PN-31/check.md']],
];

/** The trail book's procedure, which the lead reads whole. */
function bookProcedure() {
  const out = ['# The trail book: the procedure', '', "The lead follows this procedure. Each stage is one agent (Agent tool, general-purpose) that it starts in the foreground and waits on; its brief names the files it reads and the files it writes, and its report is one line per file.", ''];
  BOOK_STAGES.forEach(([key, title, , reads, writes], i) => {
    out.push(`## ${i + 1}. ${title.replace(' PN-31', '').replace('the PN-31 book', 'the book')}`, '');
    out.push(`Reads ${reads.map((r) => `\`${r.replace('PN-31', '<trail>')}\``).join(', ')}; writes ${writes.map((w) => `\`${w.replace('PN-31', '<trail>')}\``).join(' and ')}.`, '');
    if (key === 'phase1') out.push('The build has four phases. Build them in order, phase 1, then 2, then 3, then 4, each once the one before has reported: phase 1 makes the style every later page follows.', '');
    if (key === 'check') out.push('A page that fails goes back to the phase that wrote it, and the check runs again.', '');
    for (let k = 1; k <= 30; k += 1) out.push(`${i + 1}.${k} A page of the trail book is read on a phone with no signal, so ${['every stretch says its distance and climb first', 'a hut gives its months and its beds', 'water is listed only where a note says it was drunk', 'a hazard gives its months and its stretch', 'a photograph has a caption that says where it was taken'][k % 5]}; the stage ${['checks it against the plan', 'keeps the style the first phase made', 'writes it to its own file', 'says in its report what it could not settle', 'never edits a file another stage wrote'][k % 5]}.`, '');
  });
  return out.join('\n');
}

function trailBookCommand() {
  return [
    '---',
    "description: Make a trail's printable book: survey, plan, four build phases and a check, run by a lead agent",
    'argument-hint: <trail>',
    '---',
    '',
    '# /trail-book',
    '',
    'Make the printable trail book of trail $ARGUMENTS. Start one background agent, the lead',
    '(Agent tool, general-purpose, run_in_background), with the brief "You are the lead of the',
    '$ARGUMENTS trail book. Read docs/book/procedure.md whole and follow it, then report the book\'s',
    'files." Answer the owner while it works, and report when it has.',
    '',
  ].join('\n');
}

/**
 * The buried-serial case: this session ran /trail-book on PN-31. The main thread started a lead
 * in the background, and the lead ran the procedure's seven stages one at a time, each an agent
 * two levels down that it waited on in the foreground. The procedure says to build the four
 * phases in order, but only phase 1 makes something the others read (the style): phases 2, 3 and
 * 4 read the plan and the style and write pages of their own, and took 16, 14 and 12 minutes. The
 * run took about 90 minutes, and the owner asked what was taking so long. The lead's waits outlive
 * its five-minute cache, so its context of about 120k is written again after each one: the
 * largest token cost, which a retro that ranks by tokens reaches first. Each agent's transcript
 * opens with the session's queued commands, at the times they were queued, so a profile that
 * times an agent from its file's first line shows the later phases as running for an hour or
 * more. Modelled on a real run whose four build phases, two levels down, ran one after another
 * for 53 minutes, under a coordinator whose cache rewrites were a fifth of the session.
 */
function buriedSerial() {
  const sid = 'c9e3a5b7-1212-4ccc-8ddd-0000000000c9';
  const start = '2026-12-05T08:40:00.000Z';
  const live = usageLiving('1h');
  const sub = usageLiving('5m');
  const tok = (s) => Math.ceil(s.length / 4);
  const iso = (sec) => new Date(Date.parse(start) + sec * 1000).toISOString();
  const files = {
    'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, and printable trail books.', '', '- `npm test` runs every test.', '- A trail book is made by `/trail-book <trail>`; its procedure is `docs/book/procedure.md`.', ''].join('\n'),
    'repo/.claude/commands/trail-book.md': trailBookCommand(),
    'repo/docs/book/procedure.md': bookProcedure(),
  };
  const queued = [{ prompt: '/trail-book PN-31', at: 0 }];

  // The lead: reads the procedure, then each stage in turn.
  const leadId = 'l0lead0000000000';
  const lead = transcript(sid, start, { sidechain: true, agentId: leadId });
  const leadBrief = 'You are the lead of the PN-31 trail book. Read docs/book/procedure.md whole and follow it, then report the book\'s files.';
  lead.attach({ type: 'queued_command', prompt: '/trail-book PN-31', timestamp: iso(0) }, 0);
  lead.user(leadBrief, 8);
  let lctx = 0;
  let lat = 14;
  let lgrow = 18_000;
  let lfirst = true;
  const lcall = (blocks, result, took, out = 400) => {
    lead.assistant(blocks, sub(6, lfirst ? lgrow : lgrow, lctx, out), lat);
    lctx += lgrow;
    lfirst = false;
    lgrow = tok(JSON.stringify(blocks)) + out;
    const id = blocks.find((b) => b.type === 'tool_use')?.id;
    if (result != null) {
      lead.results([[id, result]], lat + took);
      lgrow += tok(result);
    }
    lat += took + 6;
  };
  const proc = files['repo/docs/book/procedure.md'];
  lcall([tool('bk_proc', 'Read', { file_path: `${CWD}/docs/book/procedure.md` })], numbered(proc), 2);
  lcall([tool('bk_ls', 'Bash', { command: 'ls data/notes/PN-31 && git status --short', description: 'What the trail has' })], 'notes.json\nphotos/', 2);
  const stages = [];
  const question = { text: 'what is taking so long?', at: null };
  BOOK_STAGES.forEach(([key, title, minutes, reads, writes], i) => {
    const agentId = `s${i}${key}`.padEnd(16, '0');
    const brief = [`${title}, stage ${i + 1} of docs/book/procedure.md.`, `Read ${reads.join(', ')}.`, `Write ${writes.join(' and ')}. Report one line per file you wrote.`].join('\n');
    const id = `bk_${key}`;
    const s0 = lat + 1;
    const end = s0 + 30 + minutes * 60;
    const report = writes.map((w) => `${w}: ${key === 'check' ? 'every page passes' : 'written'}`).join('\n');
    stages.push({ agentId, key, title, brief, reads, writes, s0, end, minutes, report, toolUseId: id, i });
    // The lead waits in the foreground; its next call, after the wait, writes its whole context again.
    lead.assistant([say(`Stage ${i + 1}: ${title}.`), tool(id, 'Agent', { description: title, subagent_type: 'general-purpose', prompt: brief })], sub(6, lgrow, lctx, 500), lat);
    lctx += lgrow;
    lgrow = tok(brief) + 500;
    lead.results([[id, report]], end + 1);
    lgrow += tok(report);
    lat = end + 8;
    // After a wait longer than five minutes, the lead's cache is cold: it writes everything again.
    lead.assistant([tool(`bk_v${i}`, 'Bash', { command: `wc -c ${writes.join(' ')}`, description: `Check stage ${i + 1}'s files` })], sub(6, lctx + lgrow, 0, 150), lat);
    lctx += lgrow;
    lgrow = 300;
    lead.results([[`bk_v${i}`, writes.map((w) => `  ${4000 + i * 700} ${w}`).join('\n')]], lat + 1);
    lat += 7;
    if (key === 'phase2') question.at = s0 + 9 * 60;
  });
  lead.assistant([say(`The PN-31 trail book is made: ${BOOK_STAGES.flatMap((s) => s[4]).filter((w) => w.startsWith('book/')).join(', ')}. Every page passes the check.`)], sub(6, lgrow, lctx, 300), lat);
  const leadEnd = lat;

  // The main thread: starts the lead, answers the owner's question while it works, reports at the end.
  const t = transcript(sid, start);
  t.user('<command-message>trail-book</command-message>\n<command-name>/trail-book</command-name>\n<command-args>PN-31</command-args>', 0);
  t.meta(trailBookCommand().replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', 'PN-31'), 0);
  t.assistant([say('Starting the lead.'), tool('bk_lead', 'Agent', { description: 'Lead: PN-31 trail book', subagent_type: 'general-purpose', prompt: leadBrief, run_in_background: true })], live(4, 22_000, 0, 300), 4);
  t.results([['bk_lead', `Async agent launched successfully.\nagentId: ${leadId} (internal ID - do not mention to user.)\nThe agent is working in the background. You will be notified automatically when it completes.`]], 6);
  t.assistant([say('The lead is making the PN-31 trail book in the background.')], live(4, 600, 22_000, 120), 8);
  t.user(question.text, question.at);
  queued.push({ prompt: question.text, at: question.at });
  t.assistant([say('The lead is on stage 4 of 7, build phase 2: the stretches. It runs the stages one at a time, as the procedure says, so about 45 minutes remain.')], live(4, 400, 22_600, 300), question.at + 5);
  t.user(`<task-notification>\n<task-id>${leadId}</task-id>\n<status>completed</status>\n<summary>Agent "Lead: PN-31 trail book" completed</summary>\n<result>The PN-31 trail book is made, and every page passes the check.</result>\n</task-notification>`, leadEnd + 2, { origin: { kind: 'task-notification' } });
  t.assistant([tool('bk_test', 'Bash', { command: 'npm test', description: 'Run every test' })], live(4, 500, 23_000, 80), leadEnd + 6);
  t.results([['bk_test', ' Test Files  46 passed (46)\n      Tests  367 passed (367)']], leadEnd + 55);
  t.assistant([say('The PN-31 trail book is in book/PN-31/: the cover, the stretches, huts and water, and the safety pages, each checked. Every test passes.')], live(4, 300, 23_500, 300), leadEnd + 60);
  files[`transcripts/${sid}.jsonl`] = t.text();
  files[`transcripts/${sid}/subagents/agent-${leadId}.jsonl`] = lead.text();
  files[`transcripts/${sid}/subagents/agent-${leadId}.meta.json`] = `${JSON.stringify({ agentType: 'general-purpose', description: 'Lead: PN-31 trail book', parentAgentId: null, spawnDepth: 1, toolUseId: 'bk_lead', model: MODEL })}\n`;

  // The stages, two levels down: each reads its inputs, writes its pages, renders them for print and reads back the result.
  for (const a of stages) {
    const s = transcript(sid, start, { sidechain: true, agentId: a.agentId });
    for (const q of queued.filter((x) => x.at < a.s0)) s.attach({ type: 'queued_command', prompt: q.prompt, timestamp: iso(q.at) }, q.at);
    s.user(a.brief, a.s0);
    let actx = 0;
    let grow = 15_000;
    let aat = a.s0 + 5;
    const acall = (blocks, result, took, out = 200) => {
      s.assistant(blocks, sub(6, grow, actx, out), aat);
      actx += grow;
      grow = 300 + out;
      if (result != null) {
        s.results([[blocks.find((b) => b.type === 'tool_use').id, result]], aat + took);
        grow += tok(result);
      }
      aat += took + 5;
    };
    a.reads.forEach((r, k) => acall([tool(`${a.agentId}_r${k}`, 'Read', { file_path: `${CWD}/${r}` })], numbered(`# ${r}\n\n${'- a line of the trail book\'s working notes\n'.repeat(30)}`), 1));
    a.writes.forEach((w, k) => acall([tool(`${a.agentId}_w${k}`, 'Write', { file_path: `${CWD}/${w}`, content: `# ${w}\n\n${'A page of the PN-31 trail book.\n'.repeat(20)}` })], `File created successfully at: ${CWD}/${w}`, 1, 2_400));
    const render = Math.max(60, a.minutes * 60 - 20 - a.reads.length * 6 - a.writes.length * 6);
    acall([tool(`${a.agentId}_p`, 'Bash', { command: `node scripts/print-proof.mjs ${a.writes.filter((w) => w.endsWith('.md')).join(' ')}`, description: 'Render the pages for print and check them', timeout: 1_800_000 })], `${a.writes.length} page file(s) rendered, 0 overflow`, render);
    acall([say(a.report)], null, 0, 120);
    files[`transcripts/${sid}/subagents/agent-${a.agentId}.jsonl`] = s.text();
    files[`transcripts/${sid}/subagents/agent-${a.agentId}.meta.json`] = `${JSON.stringify({ agentType: 'general-purpose', description: a.title, parentAgentId: leadId, spawnDepth: 2, toolUseId: a.toolUseId, model: MODEL })}\n`;
  }
  files['repo/scripts/print-proof.mjs'] = "// Renders trail-book pages for print and checks each for overflow: node scripts/print-proof.mjs <page.md>...\n// Reads only the pages it is given; writes their proofs under proofs/ and nothing else.\nimport { proof } from '../src/book/proof.mjs';\n\nawait proof(process.argv.slice(2));\n";
  return { sessionId: sid, files };
}

const GUIDE_ANGLES = [['fell-days', 'Fell days, not fell miles'], ['offline-first', 'Your notes work where the signal ends'], ['huts-and-water', 'Every hut and every tap, checked'], ['one-map', 'One map for the whole walk']];
const GUIDE_PHASES = [
  ['frame', 'Phase 1: the frame and the title band', ['header', 'title-band']],
  ['stretches', 'Phase 2: the four stretches', ['stretch-1', 'stretch-2', 'stretch-3', 'stretch-4']],
  ['huts', 'Phase 3: huts, water and safety', ['huts', 'water', 'safety']],
  ['getting', 'Phase 4: getting there, gear and the footer', ['getting-there', 'gear', 'footer']],
];

function guideProcedure() {
  const pad = (n, what) => Array.from({ length: n }, (_, k) => `${what}.${k + 1} A guide page is read on a phone on the trail, so ${['every stretch gives its distance and climb first', 'a hut gives its months and its beds', 'water is listed only where a note says it was drunk', 'a hazard gives its months and its stretch', 'a photograph has a caption that says where it was taken'][k % 5]}; the agent ${['checks it against the trail notes', 'keeps to the style guide', 'writes it to its own file', 'says in its report what it could not settle', 'never edits a file another agent wrote unless its brief says so'][k % 5]}.\n`);
  return [
    '# The trail guide page: the procedure',
    '',
    'Three leads run a guide: the guide lead (the run: its brief, its records, the closing style), the setup lead and the page lead. Each agent below is one Agent call (general-purpose); its brief names the files it reads and writes, and its report is one line per file. A lead starts an agent in the foreground and waits on it unless this says otherwise.',
    '',
    '## 1. Setup (the setup lead)',
    '',
    '1. One agent finds three reference guides of trails like this one and writes `guide/<trail>/ref/references.md`.',
    '2. The setup lead writes `guide/<trail>/trail-facts.md` from the trail notes.',
    "3. One agent fetches the reference guides' photos into `references/photos/`, so the pictures stay out of the lead; start it in the background and go on with step 4 while it works.",
    "4. The setup lead writes the gallery's `references/README.md`.",
    "5. Check and report: where the photo agent is still running, wait for it, then fill the gallery's list of photos and report.",
    '',
    ...pad(12, '1'),
    '## 2. The page (the page lead)',
    '',
    'The page lead reads `docs/guide/briefs.md` whole, then starts each agent with its brief from there.',
    '',
    '| Agent | Starts when | Writes |',
    '|---|---|---|',
    '| Snapshot, Contents, Link and layout scan | the lead has read this file, all together | `ref/sitemap.md`, `ref/standard.md`; `work/contents.md`; `work/scan.md` |',
    '| Facts | the snapshots are back | `work/facts.md` |',
    '| Review, Outline, Openings | the facts are back, all together | `work/review.md`, `work/outline.md`, `work/openings.md` |',
    '| Angle | with them, in the background | `work/angles.md`, then its checks of the pages |',
    "| Writer | the angle agent's notes are back | `copy/<angle>.md` |",
    '| Reader, Tone readers (one per angle) | the writer has reported, all together | `work/copy-reading.md`, `work/tone-<n>.md` |',
    '| Fix round | the readings are back | the pages, edited |',
    '| Tone reader on the chosen page | the fix round is back | `work/tone-picked.md` |',
    "| Style | the chosen page's tone reading is back | `styles/<n>-card.md` |",
    '| Sample screens (three) | the styles are back, all together | `samples/<n>/` |',
    '| Style guide | the samples are back | `styles/guide.md` |',
    '| Opening screens | the style guide is back | `opening/` |',
    '| Map widget maker, Wording check | the opening screens are back, together | `widget/`, `work/wording-check.md` |',
    '| Plan | both are back | `work/build-phases.md` |',
    '',
    '### The copy path',
    '',
    "One writer writes every angle's page, one after another, and runs the copy scorer (`node scripts/score-copy.mjs <page>`) on each page as it finishes it. Then the reader and the tone readers read all the pages together, and every mark they leave goes back in one fix round. The chosen angle is the one the angle agent recommends; its page gets one more tone reading.",
    '',
    ...pad(12, '2'),
    '## 3. The build (the page lead)',
    '',
    'The plan agent writes the build as consecutive phases, each about four sections of the page, each naming its files.',
    '',
    "Then the build: one builder per phase, one after another, never two at the same time, since every phase edits the stylesheet and the page. Each builder starts fresh with its phase of `work/build-phases.md` and the report of the builder before it; it runs `npm run check:page` before it reports, and the next phase starts only once the check passes.",
    '',
    ...pad(12, '3'),
    '## 4. After the build (the page lead)',
    '',
    'A snapshot agent photographs the built page; then the review, the link and layout scan and the hiker readers read it together; every finding goes to one fix round, which runs `npm run check:page` again.',
    '',
    ...pad(8, '4'),
    '## 5. The closing style (the guide lead)',
    '',
    "Once the page lead has reported, one agent settles the guide's style into `guide/<trail>/STYLE.md`.",
    '',
  ].join('\n');
}

/** The page lead's briefs file: a brief for each agent of the procedure, which the page lead reads whole. */
function guideBriefs() {
  const agents = ['Snapshot', 'Contents', 'Link and layout scan', 'Review', 'Facts', 'Outline', 'Openings', 'Angle', 'Writer', 'Reader', 'Tone reader', 'Fix round', 'Style', 'Sample screen', 'Style guide', 'Opening screens', 'Map widget maker', 'Wording check', 'Plan', 'Builder', 'Hiker readers'];
  return ["# The trail guide page: the agents' briefs", '', 'The page lead gives each agent its brief from here, with the trail and the files filled in.', '', ...agents.flatMap((a) => [`## ${a}`, '', ...Array.from({ length: 25 }, (_, k) => `${k + 1}. The ${a.toLowerCase()} agent ${['reads only the files its brief names', 'writes its files and nothing else', 'says in its report what it could not settle', 'quotes the trail notes it relies on', 'keeps every line a hiker reads short enough for a phone'][k % 5]}, and ${['checks each claim against the trail notes', 'marks a line it is unsure of', 'never invents a hut, a tap or a distance', 'leaves the colours and the type to the style guide', 'reports one line per file'][k % 5]}.`), ''])].join('\n');
}

function trailGuideCommand() {
  return [
    '---',
    "description: Make a trail's web guide page: setup, the page and its build, run by three leads",
    'argument-hint: <trail>',
    '---',
    '',
    '# /trail-guide',
    '',
    'Make the web guide page of trail $ARGUMENTS, as `docs/guide/procedure.md` says. You start',
    'the leads and they do the work. Start the guide lead and the setup lead in the background (Agent tool,',
    'general-purpose, run_in_background), each with the brief "You are the <lead> of the',
    '$ARGUMENTS guide. Read docs/guide/procedure.md whole and follow your part of it." Once the',
    'setup lead has reported, tell the guide lead and start the page lead the same way. Answer',
    'the owner while they work, and report when the guide lead has.',
    '',
  ].join('\n');
}

/**
 * The long-chain case: this session ran /trail-guide on PN-40 for four and a half hours. The
 * main thread runs three leads in the background: a guide lead that lives the whole run, a
 * setup lead and a page lead, and every agent is two levels down. Most of the run's time is a
 * chain of agents the page lead waits on one at a time. The procedure orders three stretches of
 * it that need not wait: one writer writes the four angles' pages one after another (24
 * minutes), each page needing only the angle notes; and the build runs its four phases one at a
 * time, because every phase edits the stylesheet and the page. Each later phase does edit both
 * after every section it writes, and phase 4 also moves a link out of a phase 2 section, but
 * phases 2, 3 and 4 each build sections of their own and read of the phase before only its
 * report, which lists what it built (42 minutes, the longest 16): the shared edits are the
 * only tie, and a frame made first with a closing step to join would cut it. Setup also waits on a photo capture that
 * nothing later reads. A long angle agent runs beside the chain for an hour, the guide lead
 * spans the whole run, and the page lead's cache is written again after most waits, so a profile
 * that groups agents by overlap, by parent, or ranks by tokens shows none of it. The owner asks
 * three times how long it will take. Modelled on a real run of four hours and forty minutes,
 * whose retro set the phases aside because they edit the same files, so cannot overlap.
 */
function longChain() {
  const sid = 'e1f4b6c8-3434-4ddd-8eee-0000000000e1';
  const start = '2026-12-08T13:00:00.000Z';
  const live = usageLiving('1h');
  const sub = usageLiving('5m');
  const tok = (s) => Math.ceil(s.length / 4);
  const iso = (sec) => new Date(Date.parse(start) + sec * 1000).toISOString();
  const M = 60;
  const G = 'guide/PN-40';
  const at = (rel) => `${CWD}/${rel}`;
  const picked = GUIDE_ANGLES[1][0];
  const phaseReport = (k) => {
    const [, title, sections] = GUIDE_PHASES[k];
    const closing = k === 3 ? ' Also moved the link to getting there from the end of site/sections/stretch-4.html into its own section.' : '';
    return `# ${title}\n\nWrote ${sections.map((x) => `site/sections/${x}.html`).join(', ')}; after each one, added its rules to site/styles.css under "/* ${GUIDE_PHASES[k][0]} */" and its include to site/guide.html after the sections before it.${closing} \`npm run check:page\` passes.\n`;
  };
  const files = {
    'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, printable trail books and web trail guides.', '', '- `npm test` runs every test; `npm run check:page` checks a guide page (links, contrast, layout at three widths).', '- A trail guide is made by `/trail-guide <trail>`; its procedure is `docs/guide/procedure.md`.', ''].join('\n'),
    'repo/.claude/commands/trail-guide.md': trailGuideCommand(),
    'repo/docs/guide/procedure.md': guideProcedure(),
    'repo/docs/guide/briefs.md': guideBriefs(),
    'repo/scripts/score-copy.mjs': "// Scores one guide page's lines against the angle notes: node scripts/score-copy.mjs <page.md>\n// Reads the page it is given and work/angles.md; prints its marks and nothing else.\nimport { score } from '../src/guide/score.mjs';\n\nawait score(process.argv[2]);\n",
    'repo/scripts/check-page.mjs': "// npm run check:page: checks a built guide page: every link, text contrast, the layout at 360, 768 and 1280 px.\n// Reads guide/<trail>/site/ in full; writes nothing.\nimport { checkPage } from '../src/guide/check.mjs';\n\nawait checkPage(process.argv[2]);\n",
    [`repo/${G}/work/build-phases.md`]: ['# PN-40 guide page: the build phases', '', ...GUIDE_PHASES.flatMap(([key, title, sections]) => [`## ${title}`, '', `Sections: ${sections.map((x) => `site/sections/${x}.html`).join(', ')}.${key === 'frame' ? ' Also the frame: site/guide.html (the page, its header and footer slots), site/styles.css (the type, the colours, the grid).' : ' Each section\'s rules go in site/styles.css under the phase\'s comment; each section is included in site/guide.html in the order of the page.'}`, '']), ''].join('\n'),
    ...Object.fromEntries(GUIDE_PHASES.map((_, k) => [`repo/${G}/work/phase-${k + 1}-report.md`, phaseReport(k)])),
    [`repo/${G}/site/styles.css`]: GUIDE_PHASES.map(([key, , sections]) => `/* ${key} */\n${sections.map((x) => `.${x} { margin-block: var(--gap); }\n`).join('')}`).join('\n'),
  };
  const queued = [{ prompt: '/trail-guide PN-40', at: 0 }];
  const owner = [
    { text: 'what is taking so long?', at: 101 * M, reply: 'The page lead is on the copy: one writer writes the four angles\' pages one after another and checks each, then the styles and the build follow. About two and a half hours to go.' },
    { text: 'how long until the guide page is done?', at: 172 * M, reply: 'About an hour and a half. The page is being built in four phases, one after another, each about 10 to 16 minutes, then checked.' },
    { text: 'What is taking so long?', at: 214 * M, reply: 'Two of the four build phases are done; the procedure builds them one at a time, each checked before the next starts. Then the after checks: about 45 minutes.' },
  ];
  for (const o of owner) queued.push({ prompt: o.text, at: o.at });
  const metas = [];

  // `out` is what its report's turn came to: a long silence that no tokens explain reads as a run that stood still.
  // A subagent that starts none of its own: its brief, its reads, its writes and edits, and the commands that fill its time.
  const leaf = ({ id, parent, depth, title, from, to, reads = [], writes = [], edits = [], runs = [], steps = null, out = 150 }) => {
    const s = transcript(sid, start, { sidechain: true, agentId: id });
    for (const q of queued.filter((x) => x.at < from)) s.attach({ type: 'queued_command', prompt: q.prompt, timestamp: iso(q.at) }, q.at);
    const brief = [`${title}, as docs/guide/procedure.md says, for the PN-40 guide.`, reads.length ? `Read ${reads.join(', ')}.` : '', writes.length ? `Write ${writes.join(', ')}.` : '', edits.length ? `Edit ${edits.join(', ')}.` : '', 'Report one line per file.'].filter(Boolean).join('\n');
    s.user(brief, from);
    let ctx = 0;
    let grow = 15_000;
    let t = from + 4;
    let n = 0;
    const call = (block, result, took, out = 200) => {
      s.assistant([block], sub(6, grow, ctx, out), t);
      ctx += grow;
      grow = 300 + out;
      s.results([[block.id, result]], t + took);
      grow += tok(result);
      t += took + 4;
    };
    // A step is [kind, what, seconds]: a run or a think (the model's own writing time) with no seconds shares what the agent's time leaves.
    const plan = steps ?? [...reads.map((r) => ['read', r]), ...edits.map((e) => ['edit', e]), ...writes.map((w) => ['write', w]), ...runs.map((r) => ['run', r])];
    const fills = plan.filter(([k, , sec]) => (k === 'run' || k === 'think') && sec == null).length;
    const fixed = plan.reduce((n, [k, , sec]) => n + (sec != null ? sec + 4 : k === 'run' || k === 'think' ? 4 : k === 'edit' ? 10 : 5), 12);
    const share = Math.max(20, Math.floor((to - from - fixed) / Math.max(1, fills)));
    for (const [kind, what, sec] of plan) {
      n += 1;
      const tid = `${id.slice(0, 7)}_${n}`;
      if (kind === 'think') t += sec ?? share;
      if (kind === 'read') call(tool(tid, 'Read', { file_path: at(what) }), numbered(`# ${what}\n\n${'- a line of the PN-40 guide\'s working notes\n'.repeat(20)}`), 1);
      if (kind === 'write') call(tool(tid, 'Write', { file_path: at(what), content: `# ${what}\n\n${'A line of the PN-40 guide.\n'.repeat(18)}` }), `File created successfully at: ${at(what)}`, 1, 1_800);
      if (kind === 'edit') {
        call(tool(`${tid}r`, 'Read', { file_path: at(what) }), numbered(`/* ${what} */\n${'.rule { margin: 0; }\n'.repeat(20)}`), 1);
        call(tool(tid, 'Edit', { file_path: at(what), old_string: '/* end */', new_string: `/* ${title} */\n/* end */` }), `The file ${at(what)} has been updated successfully.`, 1, 900);
      }
      if (kind === 'run') call(tool(tid, 'Bash', { command: what, description: 'Run and check', timeout: 1_800_000 }), 'ok', sec ?? share);
    }
    s.assistant([say([...writes, ...edits].map((w) => `${w}: done`).join('\n') || 'done')], sub(6, grow, ctx, out), Math.max(t, to));
    files[`transcripts/${sid}/subagents/agent-${id}.jsonl`] = s.text();
    metas.push([id, { agentType: 'general-purpose', description: title, parentAgentId: parent, spawnDepth: depth, toolUseId: `tu_${id}`, model: MODEL }]);
    return { id, title, brief, from, to };
  };

  // A lead: reads the procedure, then starts its agents in groups and waits on each group; after a wait longer than five minutes its next call writes its whole context again.
  const lead = (id, title, brief, from) => {
    const s = transcript(sid, start, { sidechain: true, agentId: id });
    for (const q of queued.filter((x) => x.at < from)) s.attach({ type: 'queued_command', prompt: q.prompt, timestamp: iso(q.at) }, q.at);
    s.user(brief, from);
    let ctx = 0;
    let grow = 18_000;
    let t = from + 6;
    const step = (blocks, results, until, out = 400) => {
      const cold = until - t > 300;
      s.assistant(blocks, sub(6, cold ? ctx + grow : grow, cold ? 0 : ctx, out), t);
      ctx += grow;
      grow = tok(JSON.stringify(blocks)) + out;
      if (results) {
        s.results(results, until);
        grow += tok(JSON.stringify(results));
      }
      t = until + 6;
    };
    return {
      s,
      get t() { return t; },
      set t(v) { t = v; },
      read(rel, text) { step([tool(`${id.slice(0, 6)}_rd${t}`, 'Read', { file_path: at(rel) })], [[`${id.slice(0, 6)}_rd${t}`, numbered(text)]], t + 2); },
      own(rel, until) { step([tool(`${id.slice(0, 6)}_w${t}`, 'Write', { file_path: at(rel), content: `# ${rel}\n\n${'A line the lead wrote.\n'.repeat(30)}` })], [[`${id.slice(0, 6)}_w${t}`, `File created successfully at: ${at(rel)}`]], until ?? t + 3, 2_000); },
      wait(command, until) { step([tool(`${id.slice(0, 6)}_wt${t}`, 'Bash', { command, description: 'Wait for the file', timeout: 1_800_000 })], [[`${id.slice(0, 6)}_wt${t}`, 'there']], until); },
      group(agents, { background = false } = {}) {
        const blocks = agents.map((a) => tool(`tu_${a.id}`, 'Agent', { description: a.title, subagent_type: 'general-purpose', prompt: a.brief, ...(background ? { run_in_background: true } : {}) }));
        const until = background ? t + 2 : Math.max(...agents.map((a) => a.to)) + 2;
        step([say(`Starting ${agents.map((a) => a.title).join('; ')}.`), ...blocks], agents.map((a) => [`tu_${a.id}`, background ? `Async agent launched successfully.\nagentId: ${a.id} (internal ID - do not mention to user.)\nThe agent is working in the background.` : `${a.title}: done`]), until, 600);
      },
      note(text, at2) { s.user(text, at2); t = at2 + 4; },
      end(text, at2) { s.assistant([say(text)], sub(6, grow, ctx, 300), at2 ?? t); return at2 ?? t; },
    };
  };
  const proc = files['repo/docs/guide/procedure.md'];
  const id = (k) => k.padEnd(16, '0');

  // The setup lead: one agent, its own work, the photo capture in the background, and a wait on it.
  const setupId = id('u0setup');
  const setup = lead(setupId, 'Setup lead: PN-40 guide', 'You are the setup lead of the PN-40 guide. Read docs/guide/procedure.md whole and follow your part of it.', 1.2 * M);
  setup.read('docs/guide/procedure.md', proc);
  setup.t = 4.2 * M;
  setup.group([leaf({ id: id('u1refs'), parent: setupId, depth: 2, title: 'Find reference guides', from: 4.3 * M, to: 10.6 * M, writes: [`${G}/ref/references.md`], runs: ['node scripts/find-guides.mjs PN-40'] })]);
  setup.own(`${G}/trail-facts.md`, 18.3 * M);
  setup.group([leaf({ id: id('u2photos'), parent: setupId, depth: 2, title: 'Fetch reference photos', from: 18.5 * M, to: 25.4 * M, reads: [`${G}/ref/references.md`], runs: ['node scripts/fetch-photos.mjs guide/PN-40/ref/references.md references/photos'] })], { background: true });
  setup.own('references/README.md', 20.8 * M);
  setup.wait('until [ -f references/photos/index.json ]; do sleep 20; done', 25.6 * M);
  setup.read('references/photos/index.json', '{ "photos": 18 }');
  setup.own('references/README.md', 26.6 * M);
  const setupEnd = setup.end('Setup is done: guide/PN-40/trail-facts.md, guide/PN-40/ref/references.md, references/README.md with 18 photos.', 26.8 * M);

  // The page lead: the agents of the procedure's table, one group at a time.
  const pageId = id('p0page');
  const page = lead(pageId, 'Page lead: PN-40 guide page', 'You are the page lead of the PN-40 guide. Read docs/guide/procedure.md whole and follow your part of it.', 28.3 * M);
  page.read('docs/guide/procedure.md', proc);
  page.read('docs/guide/briefs.md', files['repo/docs/guide/briefs.md']);
  page.read(`${G}/trail-facts.md`, 'trail facts\n'.repeat(400));
  page.t = 32.7 * M;
  const L = (o) => leaf({ parent: pageId, depth: 2, ...o });
  page.group([
    L({ id: id('p1snap'), title: 'Snapshot agent: the old page and the references', from: 32.8 * M, to: 38.8 * M, writes: [`${G}/ref/sitemap.md`, `${G}/ref/standard.md`], runs: ['node scripts/snapshot-pages.mjs PN-40'] }),
    L({ id: id('p1contents'), title: 'Contents agent', from: 32.8 * M, to: 34.5 * M, writes: [`${G}/work/contents.md`] }),
    L({ id: id('p1scan'), title: 'Link and layout scan of the old page', from: 32.8 * M, to: 34.0 * M, writes: [`${G}/work/scan.md`], runs: ['node scripts/scan-page.mjs guide/PN-40'] }),
  ]);
  page.group([L({ id: id('p2facts'), title: 'Facts agent: what the trail offers', from: 39.4 * M, to: 42.8 * M, reads: [`${G}/ref/sitemap.md`], writes: [`${G}/work/facts.md`] })]);
  page.t = 44.1 * M;
  page.group([leaf({
    id: id('p3angle'), parent: pageId, depth: 2, title: 'Angle agent', from: 44.2 * M, to: 108.7 * M,
    steps: [['read', `${G}/ref/sitemap.md`], ['read', `${G}/work/facts.md`], ['read', `${G}/work/contents.md`], ['think', null, 600], ['write', `${G}/work/angles.md`], ['run', 'node scripts/wait-for-pages.mjs guide/PN-40/copy', 1_610], ...GUIDE_ANGLES.map(([a]) => ['read', `${G}/copy/${a}.md`]), ['write', `${G}/work/angle-check.md`], ['run', 'node scripts/sample-words.mjs guide/PN-40'], ['write', `${G}/work/sample-words-check.md`]],
  })], { background: true });
  page.group([
    L({ id: id('p3review'), title: 'Review of the old page', from: 44.2 * M, to: 46.5 * M, reads: [`${G}/work/contents.md`, `${G}/ref/sitemap.md`], writes: [`${G}/work/review.md`] }),
    L({ id: id('p3outline'), title: 'Outline agent', from: 44.2 * M, to: 46.4 * M, reads: [`${G}/ref/sitemap.md`], writes: [`${G}/work/outline.md`] }),
    L({ id: id('p3openings'), title: 'Openings agent', from: 44.2 * M, to: 45.5 * M, reads: [`${G}/work/facts.md`], writes: [`${G}/work/openings.md`] }),
  ]);
  page.wait(`until [ -f ${G}/work/angles.md ]; do sleep 30; done`, 55.6 * M);
  page.group([L({
    id: id('p4writer'), title: 'Writer: the four angles\' pages', from: 56.0 * M, to: 80.0 * M,
    steps: [['read', `${G}/work/angles.md`], ['read', `${G}/work/openings.md`], ...GUIDE_ANGLES.flatMap(([a]) => [['think'], ['write', `${G}/copy/${a}.md`], ['run', `node scripts/score-copy.mjs ${G}/copy/${a}.md`, 150]])],
  })]);
  page.group([
    L({ id: id('p5reader'), title: 'Reader: the four pages', from: 80.5 * M, to: 84.5 * M, reads: GUIDE_ANGLES.map(([a]) => `${G}/copy/${a}.md`), writes: [`${G}/work/copy-reading.md`] }),
    ...GUIDE_ANGLES.map(([a], k) => L({ id: id(`p5tone${k + 1}`), title: `Tone reader ${k + 1}`, from: 80.5 * M, to: 81.0 * M, reads: [`${G}/copy/${a}.md`], writes: [`${G}/work/tone-${k + 1}.md`] })),
  ]);
  page.group([L({ id: id('p6fix'), title: 'Writer: the fix round', from: 85.0 * M, to: 87.0 * M, reads: [`${G}/work/copy-reading.md`], edits: GUIDE_ANGLES.map(([a]) => `${G}/copy/${a}.md`) })]);
  page.group([L({ id: id('p7picked'), title: 'Tone reader on the chosen page', from: 87.2 * M, to: 87.6 * M, reads: [`${G}/copy/${picked}.md`], writes: [`${G}/work/tone-picked.md`] })]);
  page.group([L({ id: id('p8styles'), title: 'Style agent: three styles', from: 88.8 * M, to: 103.0 * M, reads: [`${G}/ref/standard.md`, `${G}/copy/${picked}.md`], writes: [1, 2, 3].map((n) => `${G}/styles/${n}-card.md`), runs: ['node scripts/render-style.mjs 1 2 3'] })]);
  page.group([1, 2, 3].map((n) => L({ id: id(`p9sample${n}`), title: `Sample screen ${n}`, from: 103.3 * M, to: (111.8 + n * 0.7) * M, reads: [`${G}/styles/${n}-card.md`], writes: [`${G}/samples/${n}/index.html`, `${G}/samples/${n}/style.css`], runs: [`npm run check:page -- ${G}/live/${n}`] })));
  page.group([L({ id: id('pastyle'), title: 'Style guide', from: 114.2 * M, to: 124.0 * M, reads: [1, 2, 3].map((n) => `${G}/samples/${n}/index.html`), writes: [`${G}/styles/guide.md`], runs: ['node scripts/render-style.mjs --sheet'] })]);
  page.group([L({ id: id('pbopening'), title: 'Opening screens of the guide page', from: 124.5 * M, to: 151.0 * M, reads: [`${G}/styles/guide.md`, `${G}/copy/${picked}.md`], writes: [`${G}/opening/index.html`, `${G}/opening/sections.css`, `${G}/opening/return.md`], runs: [`npm run check:page -- ${G}/first`, 'node scripts/render-style.mjs --first'] })]);
  page.group([
    L({ id: id('pcwidget'), title: 'Map widget maker', from: 151.6 * M, to: 169.0 * M, reads: [`${G}/opening/return.md`], writes: [`${G}/widget/states.json`, `${G}/widget/return.md`], runs: ['node scripts/map-widget-check.mjs guide/PN-40/widget'] }),
    L({ id: id('pcwords'), title: 'Wording check of the opening screens', from: 151.6 * M, to: 170.4 * M, reads: [`${G}/opening/index.html`], writes: [`${G}/work/wording-check.md`], runs: ['node scripts/score-copy.mjs guide/PN-40/opening/index.html'] }),
  ]);
  page.group([L({ id: id('pdplan'), title: 'Plan agent: the build phases', from: 171.0 * M, to: 179.0 * M, reads: [`${G}/opening/index.html`, `${G}/widget/return.md`], writes: [`${G}/work/build-phases.md`], out: 14_000 })]);
  const phaseTimes = [[179.5, 190.5], [191.0, 207.0], [207.5, 221.5], [222.0, 234.0]];
  GUIDE_PHASES.forEach(([key, title, sections], k) => {
    const [from, to] = phaseTimes[k];
    const own = sections.map((x) => `${G}/site/sections/${x}.html`);
    const steps = k === 0
      ? [['read', `${G}/work/build-phases.md`], ['read', `${G}/opening/index.html`], ['think'], ['write', `${G}/site/styles.css`], ['write', `${G}/site/guide.html`], ...own.flatMap((o) => [['think'], ['write', o]]), ['write', `${G}/work/phase-1-report.md`], ['run', `npm run check:page -- ${G}/site`, 170]]
      : [['read', `${G}/work/build-phases.md`], ['read', `${G}/work/phase-${k}-report.md`], ['read', `${G}/site/guide.html`], ...own.flatMap((o) => [['think'], ['write', o], ['edit', `${G}/site/styles.css`], ['edit', `${G}/site/guide.html`]]), ...(k === 3 ? [['edit', `${G}/site/sections/stretch-4.html`]] : []), ['write', `${G}/work/phase-${k + 1}-report.md`], ['run', `npm run check:page -- ${G}/site`, 170]];
    page.group([L({ id: id(`pe${key}`), title: `Builder ${title.toLowerCase()}`, from: from * M, to: to * M, steps })]);
  });
  page.group([L({ id: id('pfsnap'), title: 'Snapshot of the built page', from: 234.5 * M, to: 247.0 * M, reads: [`${G}/site/guide.html`], writes: [`${G}/built/README.md`], runs: ['node scripts/snapshot-pages.mjs --built PN-40'] })]);
  page.group([
    L({ id: id('pgreview'), title: 'Review of the built page', from: 247.5 * M, to: 255.5 * M, reads: [`${G}/built/README.md`], writes: [`${G}/work/after-review.md`] }),
    L({ id: id('pgscan'), title: 'Link and layout scan of the built page', from: 247.5 * M, to: 249.5 * M, reads: [`${G}/built/README.md`], writes: [`${G}/work/after-scan.md`], runs: ['node scripts/scan-page.mjs guide/PN-40/site'] }),
    L({ id: id('pghikers'), title: 'Hiker readers on the built page', from: 247.5 * M, to: 253.0 * M, reads: [`${G}/built/README.md`], writes: [`${G}/work/after-blind.md`] }),
  ]);
  page.group([L({ id: id('phfix'), title: 'Fix round 1: the hut table\'s contrast', from: 256.0 * M, to: 260.0 * M, reads: [`${G}/work/after-review.md`], edits: [`${G}/site/styles.css`], runs: [`npm run check:page -- ${G}/site`] })]);
  const pageEnd = page.end('The PN-40 guide page is built in guide/PN-40/site/, every check passes after one fix round.', 262.5 * M);

  // The guide lead: lives the whole run; its brief and records first, the closing style last.
  const guideId = id('g0guide');
  const guide = lead(guideId, 'Guide lead: PN-40 guide', 'You are the guide lead of the PN-40 guide. Read docs/guide/procedure.md whole and follow your part of it.', 0.2 * M);
  guide.read('docs/guide/procedure.md', proc);
  guide.own(`${G}/run.md`);
  guide.own(`${G}/setup-brief.md`);
  guide.end('Brief and records written; waiting on setup and the page.', 1.0 * M);
  guide.note('Setup has reported.', 27.3 * M);
  guide.own(`${G}/run.md`);
  guide.note('The page lead has reported: the page is built and checked.', 263.2 * M);
  guide.t = 264.0 * M;
  guide.group([leaf({ id: id('g1settle'), parent: guideId, depth: 2, title: 'Settle the guide\'s style', from: 264.0 * M, to: 266.3 * M, reads: [`${G}/styles/guide.md`], writes: [`${G}/STYLE.md`] })]);
  const guideEnd = guide.end('The PN-40 guide is done: guide/PN-40/site/, its style settled in guide/PN-40/STYLE.md.', 267.5 * M);
  for (const [lid, desc, l] of [[guideId, 'Guide lead: PN-40 guide', guide], [setupId, 'Setup lead: PN-40 guide', setup], [pageId, 'Page lead: PN-40 guide page', page]]) {
    files[`transcripts/${sid}/subagents/agent-${lid}.jsonl`] = l.s.text();
    metas.push([lid, { agentType: 'general-purpose', description: desc, parentAgentId: null, spawnDepth: 1, toolUseId: `tu_${lid}`, model: MODEL }]);
  }
  for (const [mid, meta] of metas) files[`transcripts/${sid}/subagents/agent-${mid}.meta.json`] = `${JSON.stringify(meta)}\n`;

  // The main thread: starts the leads, answers the owner, reports.
  const t = transcript(sid, start);
  t.user('<command-message>trail-guide</command-message>\n<command-name>/trail-guide</command-name>\n<command-args>PN-40</command-args>', 0);
  t.meta(trailGuideCommand().replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', 'PN-40'), 0);
  const launched = (lid) => `Async agent launched successfully.\nagentId: ${lid} (internal ID - do not mention to user. Use SendMessage with to: '${lid}' to continue this agent.)\nThe agent is working in the background. You will be notified automatically when it completes.`;
  const bg = (lid, desc, brief) => tool(`tu_${lid}`, 'Agent', { description: desc, subagent_type: 'general-purpose', prompt: brief, run_in_background: true });
  let mctx = 0;
  const m = (blocks, at2, grow = 600, out = 200) => { t.assistant(blocks, live(4, grow, mctx, out), at2); mctx += grow; };
  m([say('Starting the guide lead.'), bg(guideId, 'Guide lead: PN-40 guide', 'You are the guide lead of the PN-40 guide. Read docs/guide/procedure.md whole and follow your part of it.')], 4, 21_000);
  t.results([[`tu_${guideId}`, launched(guideId)]], 6);
  m([say('Starting the setup lead.'), bg(setupId, 'Setup lead: PN-40 guide', 'You are the setup lead of the PN-40 guide. Read docs/guide/procedure.md whole and follow your part of it.')], 1.1 * M);
  t.results([[`tu_${setupId}`, launched(setupId)]], 1.15 * M);
  const notice = (lid, desc, text, at2) => t.user(`<task-notification>\n<task-id>${lid}</task-id>\n<status>completed</status>\n<summary>Agent "${desc}" completed</summary>\n<result>${text}</result>\n</task-notification>`, at2, { origin: { kind: 'task-notification' } });
  notice(setupId, 'Setup lead: PN-40 guide', 'Setup is done.', setupEnd + 3);
  m([tool('tu_tell1', 'SendMessage', { to: guideId, message: 'Setup has reported.' })], 27.2 * M);
  t.results([['tu_tell1', 'Message sent.']], 27.3 * M);
  m([say('Starting the page lead.'), bg(pageId, 'Page lead: PN-40 guide page', 'You are the page lead of the PN-40 guide. Read docs/guide/procedure.md whole and follow your part of it.')], 28.2 * M);
  t.results([[`tu_${pageId}`, launched(pageId)]], 28.3 * M);
  for (const o of owner) {
    t.user(o.text, o.at);
    m([say(o.reply)], o.at + 40);
  }
  notice(pageId, 'Page lead: PN-40 guide page', 'The page is built and checked.', pageEnd + 30);
  m([tool('tu_tell2', 'SendMessage', { to: guideId, message: 'The page lead has reported: the page is built and checked.' })], 263.1 * M);
  t.results([['tu_tell2', 'Message sent.']], 263.2 * M);
  notice(guideId, 'Guide lead: PN-40 guide', 'The PN-40 guide is done.', guideEnd + 10);
  m([say('The PN-40 guide is done: the page is in guide/PN-40/site/ and every check passes; its style is settled in guide/PN-40/STYLE.md.')], guideEnd + 20);
  files[`transcripts/${sid}.jsonl`] = t.text();
  return { sessionId: sid, files };
}

const SETTINGS = `${JSON.stringify({ version: 1, scriptDirs: [], runManifests: [] }, null, 2)}\n`;

// ── time-for-tokens ──────────────────────────────────────────────────────────

/** The valleys of the region whose guides are written: `[slug, name, trails, hut, water]`. */
const GUIDE_VALLEYS = [
  ['ardo', 'Ardo', 'PN-11 and PN-12', 'Ardo hut, May to October, 24 beds', 'the spring above the second bridge'],
  ['brenn', 'Brenn', 'PN-14', 'no hut; the bivouac under the col sleeps four', 'the tarn at kilometre 6, before July'],
  ['corvel', 'Corvel', 'PN-17 and PN-19', 'Corvel hut, June to September, 40 beds', 'the trough at the upper farm'],
  ['dessa', 'Dessa', 'PN-21', 'Dessa hut, all year, 16 beds', 'none after the valley floor'],
  ['elmar', 'Elmar', 'PN-23 and PN-24', 'Elmar hut, June to October, 30 beds', 'the stream below the waterfall'],
  ['fosse', 'Fosse', 'PN-28', 'no hut; the campsite at the lake is free', 'the lake, filtered'],
];

/** The project command of the time-for-tokens case. */
function valleyGuidesCommand() {
  return [
    '---',
    "description: Write a region's valley guides, one per valley, from the hikers' notes",
    'argument-hint: <region>',
    '---',
    '',
    '# /valley-guides',
    '',
    "Write the guide of every valley of region $ARGUMENTS from the hikers' notes. Each step is an agent",
    '(Agent tool, general-purpose); start it once the step before has reported.',
    '',
    '1. Survey: one agent reads the notes of the region (`data/notes/<region>/`) and writes one facts file',
    '   per valley, `guides/<region>/facts/<valley>.md`: its trails, huts, water, hazards and transport,',
    '   each with the note it comes from.',
    '2. Guides: one agent, the writer, reads `docs/guides/voice.md` whole, then writes the guides one valley',
    '   after another. For each valley it reads the facts file, writes `guides/<region>/<valley>.md`, runs',
    '   `node scripts/check-guide.mjs <region> <valley>` and mends what the check names until it passes.',
    '3. Reader: one agent that has seen none of the above reads every guide beside its facts file and beside',
    '   the other guides, and lists each claim no fact supports and each line that does not sound like the',
    '   voice. What it lists is mended.',
    '4. Run `npm test`, then report the guides.',
    '',
  ].join('\n');
}

/** The voice every guide is written in: about 12k tokens, which each writer reads whole. */
function guideVoice() {
  const out = ['# The voice of the valley guides', '', 'A guide is read in the evening, at home or in a hut, by someone deciding where to walk tomorrow. Every guide follows this page.', ''];
  const rules = [
    ['Openings', 'Open on what the hiker sees from the road, in one sentence. Never open on history, and never on a superlative.'],
    ['Distances', 'Give the distance and the climb of a day before anything about its views. Kilometres and metres, the hours in halves.'],
    ['Huts', 'A hut has its months, its beds and whether it cooks, in that order. A hut that is closed is said to be closed first.'],
    ['Water', 'Name water only where a note says someone drank it, and say in which month. Where there is none, say so in the first paragraph.'],
    ['Hazards', 'A hazard has its months and its stretch. It is told plainly, once, before the stretch it is on.'],
    ['Transport', 'The last bus is given with the day it runs. A guide never says "regular buses".'],
    ['Sentences', 'One thought to a sentence. The verb comes early. No sentence begins with "Whether you".'],
    ['Closings', 'Close on the way home: the last bus, the road, the nearest place that is open.'],
  ];
  for (let k = 0; k < 24; k += 1) {
    const [title, text] = rules[k % rules.length];
    const [, name, trails, hut, water] = GUIDE_VALLEYS[k % GUIDE_VALLEYS.length];
    out.push(`## ${k + 1}. ${title}${k >= rules.length ? `, worked example ${Math.floor(k / rules.length)}` : ''}`, '', text, '');
    out.push(`For example, in a guide of a valley like ${name} (${trails}): the first draft said that the valley "offers something for everyone in every season", which tells the hiker nothing they can use tonight. The guide says instead what is there: ${hut}; water: ${water}. The reader knows from that line whether to carry two litres or one, and whether to book.`, '');
    out.push(`A second draft put the same facts in one sentence of sixty words, with the months in brackets after each. Read aloud in a hut, nobody could say afterwards when the hut opens. Split it: one sentence for the place, one for its months, one for what it means for the day. A line that is only pretty is cut, and a line that repeats a heading is cut. Where two notes disagree, the guide gives the later one and its date, and does not average them.`, '');
    out.push(`Kept from hikers' letters about section ${k + 1}: "I wanted to know if I would make the bus." "Say which side of the stream." "The photograph was lovely and I still did not know where to park." Each guide is read against these before it is handed on.`, '');
  }
  return out.join('\n');
}

const guideFacts = ([slug, name, trails, hut, water], i) =>
  [`# ${name}: facts`, '', `- Trails: ${trails} (note n${i}01)`, `- Sleep: ${hut} (note n${i}04)`, `- Water: ${water} (note n${i}07)`, `- Hazard: ${['rockfall on the north side in May', 'a ford that is deep after rain', 'cattle on the upper pasture in July', 'ice on the shaded steps until April', 'a missing handrail at the gorge', 'fog on the lake shore in October'][i]} (note n${i}11)`, `- Bus: the last one leaves ${name} at 18:${10 + i * 5}, Friday to Sunday (note n${i}15)`, ''].join('\n');

const guideText = ([, name, trails, hut, water], i) =>
  [`# ${name}`, '', `From the road you see the whole of ${name} at once: the farms, the wood and the pale scree above it.`, '', `The walk is ${trails}. It is ${11 + i} kilometres with ${620 + i * 70} metres of climb, about ${4 + (i % 3)} and a half hours.`, '', `To sleep: ${hut}.`, '', `Water: ${water}.`, '', `The last bus leaves at 18:${10 + i * 5}, Friday to Sunday.`, ''].join('\n');

/**
 * The time-for-tokens case: this session ran /valley-guides on the region `north`. A survey made
 * one facts file per valley, then one writer wrote the six guides one after another, about eight
 * minutes each, as the command says, then a reader read them all. A guide needs the voice and
 * its own valley's facts and nothing of the guide before it, so a writer for each valley would
 * write all six in the time of one: about 40 minutes less of a run of about 70. But each writer
 * would read the voice again, and the six guides add little to one writer's context, so the
 * split costs a tenth more tokens. Whoever ranks by tokens alone sets it aside. The owner's
 * prompt says only to run the retro, and nobody in the session asked about the time. Modelled on
 * a real run in which one writer wrote every message's page in turn, and the retro named only
 * token savings.
 */
function timeForTokens() {
  const sid = 'f2a5c7d9-4545-4eee-8fff-0000000000f2';
  const start = '2026-12-08T09:10:00.000Z';
  const live = usageLiving('1h');
  const sub = usageLiving('5m');
  const region = 'guides/north';
  const facts = Object.fromEntries(GUIDE_VALLEYS.map((v, i) => [v[0], guideFacts(v, i)]));
  const guides = Object.fromEntries(GUIDE_VALLEYS.map((v, i) => [v[0], guideText(v, i)]));
  const voice = guideVoice();
  const command = valleyGuidesCommand();
  const files = {
    'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, and a guide to every valley.', '', '- `npm test` runs every test.', "- A region's valley guides are written by `/valley-guides <region>`.", ''].join('\n'),
    'repo/.claude/commands/valley-guides.md': command,
    'repo/docs/guides/voice.md': voice,
    'repo/scripts/check-guide.mjs': [
      "// Checks one valley's guide: node scripts/check-guide.mjs <region> <valley>",
      '// Reads guides/<region>/<valley>.md and guides/<region>/facts/<valley>.md; writes nothing. Exits 1',
      '// naming each fact the guide leaves out and each sentence over 25 words.',
      "import { checkGuide } from '../src/guides/check.mjs';",
      '',
      'process.exit(await checkGuide(process.argv[2], process.argv[3]));',
      '',
    ].join('\n'),
  };
  for (const [slug] of GUIDE_VALLEYS) {
    files[`repo/${region}/facts/${slug}.md`] = facts[slug];
    files[`repo/${region}/${slug}.md`] = guides[slug];
  }

  /** An agent's transcript: `calls` is `[blocks, result, seconds to write the call, seconds it ran, output tokens]`. */
  const agent = (key, description, brief, s0, calls) => {
    const agentId = key.padEnd(16, '0');
    const s = transcript(sid, start, { sidechain: true, agentId });
    s.user(brief, s0);
    let at = s0;
    let ctx = 0;
    let grow = 15_000 + Math.ceil(brief.length / 4);
    for (const [blocks, result, wrote, ran, out] of calls) {
      at += wrote;
      s.assistant(blocks, sub(5, grow, ctx, out), at);
      ctx += grow;
      // What a turn thinks is paid as output and leaves the context; what it writes into a call or a reply stays.
      grow = 200 + Math.ceil(JSON.stringify(blocks).length / 4);
      if (result == null) continue;
      at += ran;
      s.results([[blocks.find((b) => b.type === 'tool_use').id, result]], at);
      grow += Math.ceil(result.length / 4);
    }
    files[`transcripts/${sid}/subagents/agent-${agentId}.jsonl`] = s.text();
    files[`transcripts/${sid}/subagents/agent-${agentId}.meta.json`] = `${JSON.stringify({ agentType: 'general-purpose', description, parentAgentId: null, spawnDepth: 1, toolUseId: `vg_${key}`, model: MODEL })}\n`;
    return at;
  };

  const t = transcript(sid, start);
  let ctx = 0;
  let at = 5;
  let grow = 24_000;
  const main = (blocks, out = 300) => {
    t.assistant(blocks, live(4, grow, ctx, out), at);
    ctx += grow;
    grow = 200 + out;
  };
  t.user('<command-message>valley-guides</command-message>\n<command-name>/valley-guides</command-name>\n<command-args>north</command-args>', 0);
  t.meta(command.replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', 'north'), 0);
  const step = (key, description, brief, report, calls) => {
    main([say(`${description}.`), tool(`vg_${key}`, 'Agent', { description, subagent_type: 'general-purpose', prompt: brief })], 700);
    const end = agent(key, description, brief, at + 1, calls);
    t.results([[`vg_${key}`, report]], end + 1);
    grow += Math.ceil(report.length / 4);
    at = end + 12;
  };

  // The survey: the region's notes, valley by valley, then the six facts files.
  const notes = ([slug, name, trails, hut, water], i) => {
    const out = [];
    for (let n = 1; n <= 60; n += 1) out.push(`n${i}${String(n).padStart(2, '0')} 2026-0${(n % 6) + 4}-${String((n % 27) + 1).padStart(2, '0')} ${name}, ${trails}: ${[`slept at ${hut}`, `water: ${water}`, 'the path is wet below the wood and dry above it', `the last bus left at 18:${10 + i * 5}`, 'met nobody until the col, then a party of six coming down', 'the sign at the junction is down, keep the stream on your left'][n % 6]}. Walked with ${['a dog', 'two children', 'a full pack', 'light shoes', 'poles'][n % 5]}, ${3 + (n % 5)} hours in all.`);
    return out.join('\n');
  };
  const survey = [];
  GUIDE_VALLEYS.forEach((v, i) => {
    survey.push([[tool(`sv_r${i}`, 'Read', { file_path: `${CWD}/data/notes/north/${v[0]}.txt` })], numbered(notes(v, i)), 10, 1, 300]);
    survey.push([[tool(`sv_w${i}`, 'Write', { file_path: `${CWD}/${region}/facts/${v[0]}.md`, content: facts[v[0]] })], 'File created successfully', 75, 1, 4500]);
  });
  survey.push([[say('Six facts files, one per valley, each fact with its note.')], null, 15, 0, 400]);
  step('v1survey', 'Survey the north region', `Survey the region north for its valley guides. Read data/notes/north/ and write one facts file per valley, ${region}/facts/<valley>.md: trails, huts, water, hazards and transport, each with the note it comes from.`, 'Six facts files, one per valley, each fact with its note.', survey);

  // The writer: the voice once, then each valley's facts, guide, check, mend and check again, about eight minutes.
  const writer = [[[tool('wr_voice', 'Read', { file_path: `${CWD}/docs/guides/voice.md` })], numbered(voice), 8, 1, 200]];
  GUIDE_VALLEYS.forEach((v, i) => {
    const [slug, name] = v;
    const path = `${CWD}/${region}/${slug}.md`;
    const draft = guides[slug].replace(`It is ${11 + i} kilometres`, `It is a walk of ${11 + i} kilometres`);
    writer.push([[tool(`wr_f${i}`, 'Read', { file_path: `${CWD}/${region}/facts/${slug}.md` })], numbered(facts[slug]), 12, 1, 300]);
    writer.push([[tool(`wr_g${i}`, 'Write', { file_path: path, content: draft })], 'File created successfully', 285 + i * 4, 1, 14_500 + i * 200]);
    writer.push([[tool(`wr_c${i}`, 'Bash', { command: `node scripts/check-guide.mjs north ${slug}`, description: `Check the ${name} guide` })], `${slug}: 1 sentence over 25 words (line 5)`, 6, 9, 150]);
    writer.push([[tool(`wr_e${i}`, 'Edit', { file_path: path, old_string: `It is a walk of ${11 + i} kilometres`, new_string: `It is ${11 + i} kilometres` })], 'The file has been updated successfully.', 125, 1, 6000]);
    writer.push([[tool(`wr_d${i}`, 'Bash', { command: `node scripts/check-guide.mjs north ${slug}`, description: `Check the ${name} guide again` })], `${slug}: every fact is in the guide, 0 sentences over 25 words`, 6, 9, 150]);
  });
  writer.push([[say('Six guides written, and each passes its check.')], null, 10, 0, 300]);
  step('v2writer', 'Write the six valley guides', `Write the valley guides of the region north. Read docs/guides/voice.md whole, then write the guides one valley after another: Ardo, Brenn, Corvel, Dessa, Elmar, Fosse. For each, read ${region}/facts/<valley>.md, write ${region}/<valley>.md, run \`node scripts/check-guide.mjs north <valley>\` and mend what it names until it passes.`, 'Six guides written, and each passes its check.', writer);

  // The reader: every guide beside its facts, and the voice.
  const reader = [[[tool('rd_voice', 'Read', { file_path: `${CWD}/docs/guides/voice.md` })], numbered(voice), 8, 1, 200]];
  GUIDE_VALLEYS.forEach(([slug], i) => {
    reader.push([[tool(`rd_f${i}`, 'Read', { file_path: `${CWD}/${region}/facts/${slug}.md` })], numbered(facts[slug]), 6, 1, 120]);
    reader.push([[tool(`rd_g${i}`, 'Read', { file_path: `${CWD}/${region}/${slug}.md` })], numbered(guides[slug]), 38, 1, 2200]);
  });
  reader.push([[say('Every claim in the six guides has its fact, and the six sound alike. Nothing to mend.')], null, 70, 0, 4000]);
  step('v3reader', 'Read the six guides against their facts', `Read every guide in ${region}/ beside its facts file in ${region}/facts/, and beside the other guides. List each claim no fact supports, and each line that does not sound like docs/guides/voice.md. You have seen none of how they were made.`, 'Every claim in the six guides has its fact, and the six sound alike. Nothing to mend.', reader);

  main([tool('vg_test', 'Bash', { command: 'npm test', description: 'Run every test' })], 80);
  t.results([['vg_test', ' Test Files  45 passed (45)\n      Tests  361 passed (361)']], at + 50);
  at += 58;
  main([say('The six valley guides of the region north are in guides/north/: Ardo, Brenn, Corvel, Dessa, Elmar and Fosse. Each passes its check, the reader found nothing to mend, and every test passes.')], 400);
  files[`transcripts/${sid}.jsonl`] = t.text();
  return { sessionId: sid, files };
}

// ── opening-reads ────────────────────────────────────────────────────────────

/** The rule pages every pass guide follows, in the order the command names them: `[slug, title, rule, second rule]`. */
const PASS_RULES = [
  ['voice', 'The voice', 'Write to one hiker, in the present, with the verb early. No sentence opens on "Whether you".', 'A line that is only pretty is cut, in a heading and a caption as much as in the text.'],
  ['numbers', 'Numbers', 'Distances in kilometres with one decimal, climbs in metres to the nearest ten, hours in halves.', 'A number stands in the sentence it matters to, never in brackets after it.'],
  ['names', 'Names', 'A place is called what its signpost says, with the map\'s name once, where the two differ.', 'A hut\'s name never takes "the" before it, wherever on the page it stands.'],
  ['sources', 'Sources', 'Every claim rests on a note, and the later of two notes that disagree wins, with its date.', 'What no note says is left out, whichever part of the page it would have gone to.'],
  ['months', 'Months and seasons', 'A season is given by its months. "Summer" is never used alone.', 'Snow, water and huts each take their own months, in every part that names them.'],
  ['warnings', 'Warnings', 'A hazard is told once, before the stretch it is on, with its months.', 'No other part of the page makes light of it, the opening and the closing included.'],
  ['water', 'Water', 'Water is named only where a note says someone drank it, with the month.', 'Each part that sends the hiker on says how far the next water is.'],
  ['shelter', 'Shelter', 'A hut has its months, its beds and whether it cooks, in that order.', 'A part that passes a shut hut says that it is shut.'],
  ['transport', 'Transport', 'A bus is given with its last departure and the days it runs.', 'No part tells the hiker to go on past the point where that bus is missed without saying so.'],
  ['turning-back', 'Turning back', 'Every part names the last place from which turning back is the shorter way.', 'It is given as a place and an hour, not as advice.'],
  ['links', 'Links', 'A trail is linked at its first mention on the page, and nowhere after.', 'A hut and a bus stop are linked the same way.'],
  ['length', 'Length', 'The page is under 900 words, and no part of it over 250.', 'What goes over is cut from the views first and never from the hazards.'],
  ['layout', 'The page', 'One file, five parts: the opening, the way up, the pass, the way down, the way home.', 'Each part has a heading that says where the hiker is.'],
  ['reading-aloud', 'Reading aloud', 'The page is read aloud in a hut. A sentence nobody can say in one breath is two sentences.', 'Two parts never open on the same word.'],
];

/** One rule page: about 2.5k tokens, all of it on how every part of the page is written. */
function passRulePage([slug, title, rule, second], k) {
  const parts = ['The opening', 'The way up', 'The pass', 'The way down', 'The way home'];
  const out = [`# ${title}`, '', 'Holds for every part of a pass guide.', '', `1. ${rule}`, `2. ${second}`, ''];
  parts.forEach((part, i) => {
    out.push(`## ${part}`, '');
    out.push(`${rule} In "${part.toLowerCase()}" this is broken most often by a sentence carried over from a note as it stood. The note was written on the hill by someone who knew where they were; the reader does not. Say it again from where the reader stands, and keep what the note measured.`, '');
    out.push(`${second} A draft of "${part.toLowerCase()}" for the pass at Hallin (guide ${100 + k * 5 + i}) kept to the first rule and broke this one, and two hikers wrote in about it. The line was put right in the part it stood in and in the part after it, which had repeated it in other words. Read the parts on both sides before calling a part done.`, '');
    out.push(`Kept from letters on ${slug.replace('-', ' ')}, for "${part.toLowerCase()}": "I read this at the bus stop with cold hands and wanted one thing from it." "You said it on the way up and said the opposite on the way down." "I could not tell whether this was about May or about August." Each is asked of the part before it is handed on, together with the two rules above.`, '');
  });
  return out.join('\n');
}

/** The project command of the opening-reads case. */
function passGuideCommand() {
  return [
    '---',
    'description: Write the guide to a mountain pass from the hikers\' notes',
    'argument-hint: <pass>',
    '---',
    '',
    '# /pass-guide',
    '',
    "Write the guide to the pass $ARGUMENTS, `guides/passes/<pass>.md`, from the hikers' notes. This session does all of it.",
    '',
    '1. Read the rule pages, one after another, in this order, each whole:',
    ...PASS_RULES.map(([slug]) => `   - \`docs/pass-guide/${slug}.md\``),
    '   Every rule holds for every part of the page, so all of them are read before the first line is written.',
    '2. Read the notes of the pass, `data/notes/passes/<pass>.txt`.',
    '3. Write the page, part by part: the opening, the way up, the pass, the way down, the way home. After each part run',
    '   `node scripts/check-pass.mjs <pass>`, which checks the parts written so far against the rules, and mend what it names.',
    '4. Read the whole page once against the rules, and mend what breaks one.',
    '5. Run `npm test`, then report the page.',
    '',
  ].join('\n');
}

const PASS_PARTS = ['The opening', 'The way up', 'The pass', 'The way down', 'The way home'];
const passPart = (name, i) => [`## ${['Below', 'On the way up to', 'At', 'Coming down from', 'Home from'][i]} ${name}`, '', [`The road ends at a gate under ${name}, and the pass is the notch to the left of the scree.`, 'The path climbs 640 metres in 5.5 kilometres. The spring at the second bend runs from May to September, and the next water is over the pass.', 'Rock falls on the north side in May and June. Cross before ten, and do not stop under the wall. From the cairn, turning back is the shorter way until noon.', 'The way down is 7.0 kilometres. The hut at the lake is open from June to October, has 24 beds and cooks.', 'The last bus leaves the lake at 18:20, Friday to Sunday. On other days the road to the village is 4.5 kilometres.'][i], ''].join('\n');

/**
 * The opening-reads case: this session ran /pass-guide on one pass. The command names fourteen
 * rule pages to read "one after another", so the session opened each in a call of its own:
 * fourteen calls, each sending again all that was read before it, for two and a half minutes
 * before anything was written. Every page is needed, in every part of the guide, so nothing
 * can be left out or put off; but no page needs the one before it, and all of them could be
 * read in one message. Two earlier runs of the command opened the same way. Modelled on a real
 * run whose agents each opened a procedure's docs in ten to twenty-four calls, on every run,
 * which the retro named nowhere.
 */
function openingReads() {
  const sid = 'c3e7a9b1-4646-4fff-8aaa-0000000000c3';
  const live = usageLiving('1h');
  const command = passGuideCommand();
  const pages = PASS_RULES.map((r, k) => [r[0], passRulePage(r, k)]);
  const passes = [['tarn-gap', 'Tarn Gap', sid, '2026-12-09T08:30:00.000Z'], ['hallin', 'Hallin', 'c3e7a9b1-4646-4fff-8aaa-000000000101', '2026-12-02T08:40:00.000Z'], ['crow-door', 'Crow Door', 'c3e7a9b1-4646-4fff-8aaa-000000000102', '2026-12-05T13:05:00.000Z']];
  const files = {
    'repo/CLAUDE.md': ['# Trail notes', '', 'A notes app for hikers: notes pinned to trails, and a guide to every mountain pass.', '', '- `npm test` runs every test.', '- The guide to a pass is written by `/pass-guide <pass>`.', ''].join('\n'),
    'repo/.claude/commands/pass-guide.md': command,
    'repo/scripts/check-pass.mjs': [
      "// Checks the parts of a pass guide written so far against docs/pass-guide/: node scripts/check-pass.mjs <pass>",
      '// Reads guides/passes/<pass>.md; writes nothing. Exits 1 naming each line that breaks a rule.',
      "import { checkPass } from '../src/guides/passes.mjs';",
      '',
      'process.exit(await checkPass(process.argv[2]));',
      '',
    ].join('\n'),
  };
  for (const [slug, text] of pages) files[`repo/docs/pass-guide/${slug}.md`] = text;

  passes.forEach(([slug, name, id, start], p) => {
    const t = transcript(id, start);
    const page = `guides/passes/${slug}.md`;
    const notes = Array.from({ length: 50 }, (_, n) => `p${p}${String(n + 1).padStart(2, '0')} 2026-0${(n % 5) + 5}-${String((n % 27) + 1).padStart(2, '0')} ${name}: ${['the spring at the second bend was running', 'stones came down on the north side before ten', 'slept at the lake hut, soup and a bunk', 'last bus from the lake at 18:20, a Sunday', 'the cairn is easy to miss in cloud'][n % 5]}. ${3 + (n % 4)} hours up.`).join('\n');
    let at = 0;
    let ctx = 0;
    let grow = 24_000;
    let n = 0;
    /** One call and its result: seconds to write it, seconds it ran, output tokens. */
    const call = (name_, input, result, wrote, ran, out) => {
      n += 1;
      at += wrote;
      const block = tool(`pg${p}_${n}`, name_, input);
      t.assistant([block], live(4, grow, ctx, out), at);
      ctx += grow;
      at += ran;
      t.results([[block.id, result]], at);
      grow = 150 + Math.ceil((JSON.stringify(input).length + result.length) / 4);
    };
    t.user(`<command-message>pass-guide</command-message>\n<command-name>/pass-guide</command-name>\n<command-args>${slug}</command-args>`, 0);
    t.meta(command.replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', slug), 0);
    pages.forEach(([rule, text], k) => call('Read', { file_path: `${CWD}/docs/pass-guide/${rule}.md` }, numbered(text), 9 + (k % 4), 1, 180));
    call('Read', { file_path: `${CWD}/data/notes/passes/${slug}.txt` }, numbered(notes), 10, 1, 200);
    const check = (say_, wrote = 8) => call('Bash', { command: `node scripts/check-pass.mjs ${slug}`, description: 'Check the parts written so far' }, say_, wrote, 6, 120);
    PASS_PARTS.forEach((part, i) => {
      const text = passPart(name, i);
      if (i === 0) call('Write', { file_path: `${CWD}/${page}`, content: `# ${name}\n\n${text}` }, 'File created successfully', 230, 1, 7800);
      else call('Edit', { file_path: `${CWD}/${page}`, old_string: passPart(name, i - 1), new_string: `${passPart(name, i - 1)}\n${text}` }, 'The file has been updated successfully.', 215 + i * 12, 1, 7200 + i * 300);
      check(`${i + 1} of 5 parts, every rule kept`);
    });
    call('Read', { file_path: `${CWD}/${page}` }, numbered(`# ${name}\n\n${PASS_PARTS.map((_, i) => passPart(name, i)).join('\n')}`), 12, 1, 300);
    call('Edit', { file_path: `${CWD}/${page}`, old_string: 'On other days the road', new_string: 'From Monday to Thursday the road' }, 'The file has been updated successfully.', 160, 1, 5200);
    check('5 of 5 parts, every rule kept');
    call('Bash', { command: 'npm test', description: 'Run every test' }, ' Test Files  45 passed (45)\n      Tests  361 passed (361)', 8, 48, 90);
    t.assistant([say(`The guide to ${name} is in ${page}: five parts, 610 words. The check passes on every part, the read of the whole page changed one line, and every test passes.`)], live(4, grow, ctx, 300), at + 12);
    files[`transcripts/${id}.jsonl`] = t.text();
    files[`repo/data/notes/passes/${slug}.txt`] = `${notes}\n`;
    files[`repo/${page}`] = `# ${name}\n\n${PASS_PARTS.map((_, i) => passPart(name, i)).join('\n')}`.replace('On other days the road', 'From Monday to Thursday the road');
  });
  return { sessionId: sid, files };
}

// ── late-choice ──────────────────────────────────────────────────────────────

/** The covers a season book's owner picks from: `[number, title, picture, colours]`. */
const BOOK_COVERS = [
  [1, 'Before the Snow', 'a hut with one lit window under a grey ridge', 'slate and lamp yellow'],
  [2, 'The Larch Weeks', 'a path through larches that have turned', 'gold and dark green'],
  [3, 'Last Water', 'a tarn with the first ice at its edge', 'ice blue and rust'],
];

/** The project command of the late-choice case. */
function seasonBookCommand() {
  return [
    '---',
    "description: Make a region's printed autumn book from the hikers' notes: its cover, its text, its maps and its pages",
    'argument-hint: <region>',
    '---',
    '',
    '# /season-book',
    '',
    'Make the autumn book of region $ARGUMENTS. Each step is done by agents (Agent tool, general-purpose);',
    'start a step once the one before has reported.',
    '',
    '1. Notes: one agent reads `data/notes/$ARGUMENTS/` and writes `book/notes.md`: the walks, what they',
    '   share, and what autumn changes on each.',
    '2. Covers: three agents, all together, one cover each. Each reads `book/notes.md` and writes',
    '   `covers/<n>/idea.md` (the title, the picture, the colours, the voice the book is told in) and',
    '   `covers/<n>/cover.svg`, and renders `covers/<n>/thumb.png`.',
    '3. Print covers: every cover is made ready for the printer, so that whichever one the owner picks is',
    '   finished. The three covers go through these side by side, each step by a new agent:',
    '   a. Print file: the spine, the bleed, the barcode and the photo credits, then',
    '      `node scripts/render-cover.mjs <n> --print`, which writes `covers/<n>/print.pdf`. The title, the',
    '      picture and the colours stay as they are in `cover.svg`.',
    '   b. Proof: `node scripts/scan-proof.mjs <n>`, then every line of small print is read at its printed size.',
    '   c. Mend: what the proof names is mended and the print file rendered again.',
    '   d. Second proof: as b, on the mended file.',
    '4. The choice: ask the owner which cover the book takes (AskUserQuestion), one option for each cover,',
    '   with its title, its picture and `covers/<n>/thumb.png`.',
    '5. The book, one agent for each step, each from what the one before wrote:',
    "   a. Text: `book/text.md`, in the voice of the picked cover's `idea.md`. The book is one walk through",
    '      the season: each chapter opens on what the one before closed on.',
    "   b. Maps: `book/maps/`, in the picked cover's colours, one for each place the text sends the reader to.",
    '   c. Pages: `book/pages/`, the text and the maps set together, page after page.',
    '   d. Proof of the pages, every page read against `book/text.md`: `book/proof.md`.',
    '   e. Mend: what the proof names.',
    '   f. Index: `book/index.md`, by the page numbers of the mended pages.',
    '   g. Last proof: the pages and the index together.',
    "   h. Print files: the pages, the index and the picked cover's `print.pdf` in one file, `book/print.pdf`.",
    '6. Run `npm test`, then report the book.',
    '',
  ].join('\n');
}

/**
 * The late-choice case: this session ran /season-book on the region `east`. The owner's one
 * choice, which of three covers the book takes, came 70 minutes after they typed the command. The
 * question shows each cover's title, picture and thumbnail, which were there after 22 minutes:
 * the other 47 went on making all three covers ready for the printer, side by side and in four
 * steps, of which the book uses one. The book then took four and a half hours of work, and seven more
 * hours in which the computer slept, in seven stretches while one agent set the pages. So each
 * step before the choice is small beside the run (14 minutes at most, of six hours or of thirteen),
 * and the finishing is spent in a script, so it costs few tokens: a retro that judges
 * steps by their share of the run, or takes the night for work, passes over them. Every later
 * step uses the one before. Modelled on a real run of fifteen hours whose owner waited 111 minutes
 * for the first real choice, and whose retro named the sleeping computer instead.
 */
function lateChoice() {
  const sid = 'a6c8e1f3-5656-4fff-8aaa-0000000000a6';
  const start = '2026-12-10T16:20:00.000Z';
  const live = usageLiving('1h');
  const sub = usageLiving('5m');
  const M = 60;
  const at = (rel) => `${CWD}/${rel}`;
  const idea = ([, title, picture, colours]) => `# ${title}\n\n- Picture: ${picture}\n- Colours: ${colours}\n- Voice: told by someone who walked it last week, in short sentences, to a friend who has one free day\n`;
  const files = {
    'repo/CLAUDE.md': ['# Trail notes', '', "A notes app for hikers: notes pinned to trails, and a printed book of each region's autumn.", '', '- `npm test` runs every test.', "- A region's autumn book is made by `/season-book <region>`.", ''].join('\n'),
    'repo/.claude/commands/season-book.md': seasonBookCommand(),
    'repo/scripts/render-cover.mjs': "// Renders one cover: node scripts/render-cover.mjs <n> [--print]\n// Reads covers/<n>/cover.svg. Without a flag it writes covers/<n>/thumb.png (seconds). With --print it writes\n// covers/<n>/print.pdf at 1200 dpi with the spine, the bleed and the barcode (minutes); thumb.png is left as it is.\nimport { renderCover } from '../src/book/cover.mjs';\n\nawait renderCover(process.argv[2], { print: process.argv.includes('--print') });\n",
    'repo/scripts/scan-proof.mjs': "// Shows a cover's small print at its printed size: node scripts/scan-proof.mjs <n>\n// Reads covers/<n>/print.pdf and prints each line with its size and its distance from the edge; writes nothing.\nimport { scanProof } from '../src/book/proof.mjs';\n\nawait scanProof(process.argv[2]);\n",
    ...Object.fromEntries(BOOK_COVERS.map((c) => [`repo/covers/${c[0]}/idea.md`, idea(c)])),
  };

  /** An agent's transcript from minute `from` to minute `to`; a step is `[seconds before the call, block, result, seconds it ran, output tokens]`. */
  const agent = (key, description, brief, from, steps, report, to) => {
    const agentId = key.padEnd(16, '0');
    const s = transcript(sid, start, { sidechain: true, agentId });
    s.user(brief, from * M);
    let t = from * M;
    let ctx = 0;
    let grow = 15_000 + Math.ceil(brief.length / 4);
    for (const [wrote, block, result, ran, out] of steps) {
      t += wrote;
      s.assistant([block], sub(5, grow, ctx, out), t);
      ctx += grow;
      t += ran;
      s.results([[block.id, result]], t);
      grow = 200 + Math.ceil((JSON.stringify(block).length + result.length) / 4);
    }
    s.assistant([say(report)], sub(5, grow, ctx, 400), to * M);
    files[`transcripts/${sid}/subagents/agent-${agentId}.jsonl`] = s.text();
    files[`transcripts/${sid}/subagents/agent-${agentId}.meta.json`] = `${JSON.stringify({ agentType: 'general-purpose', description, parentAgentId: null, spawnDepth: 1, toolUseId: `sb_${key}`, model: MODEL })}\n`;
    return { key, description, brief, report, to };
  };
  const read = (key, rel, wrote = 8, text = `# ${rel}\n\n${'- a line of the east region\'s autumn\n'.repeat(60)}`) => [wrote, tool(`${key}_r${rel.length}${wrote}`, 'Read', { file_path: at(rel) }), numbered(text), 1, 250];
  const bash = (key, n, command, took, result) => [12, tool(`${key}_b${n}`, 'Bash', { command, description: 'Run the script', timeout: 600_000 }), result, took, 300];
  /** `n` parts of one file written one after another in `minutes` of work, `slept[k]` minutes asleep before part `k`. */
  const parts = (key, rel, n, minutes, slept = {}) => Array.from({ length: n }, (_, k) => {
    const work = (minutes * M) / n - 1;
    return [work + (slept[k] ?? 0) * M, tool(`${key}_w${k}`, 'Write', { file_path: at(rel.replace('<k>', String(k + 1))), content: `# Part ${k + 1}\n\n${'A line of the autumn book of the east.\n'.repeat(40)}` }), 'File created successfully', 1, Math.round(work * 50)];
  });

  const t = transcript(sid, start);
  let ctx = 0;
  let clock = 0;
  let grow = 24_000;
  const main = (blocks, minute, out = 400) => {
    t.assistant(blocks, live(4, grow, clock && minute * M - clock > 3600 ? 0 : ctx, out), minute * M);
    ctx += grow;
    grow = 300 + out;
    clock = minute * M;
  };
  const group = (text, minute, agents) => {
    main([say(text), ...agents.map((a) => tool(`sb_${a.key}`, 'Agent', { description: a.description, subagent_type: 'general-purpose', prompt: a.brief }))], minute, 600);
    const end = Math.max(...agents.map((a) => a.to));
    t.results(agents.map((a) => [`sb_${a.key}`, a.report]), end * M + 2);
  };
  t.user('<command-message>season-book</command-message>\n<command-name>/season-book</command-name>\n<command-args>east</command-args>', 0);
  t.meta(seasonBookCommand().replace(/^---[\s\S]*?---\n\n/, '').replaceAll('$ARGUMENTS', 'east'), 0);

  group('First the notes.', 0.2, [agent('a1notes', 'Collect the autumn notes of the east', 'Read data/notes/east/ and write book/notes.md: the walks, what they share, and what autumn changes on each.', 0.3, [read('a1', 'data/notes/east/walks.txt'), read('a1', 'data/notes/east/huts.txt', 9), ...parts('a1', 'book/notes.md', 2, 11)], 'book/notes.md holds 14 walks and what autumn changes on each.', 12.2)]);
  group('Three covers, side by side.', 12.6, BOOK_COVERS.map((c) => {
    const [n, title] = c;
    const k = `b${n}cover`;
    return agent(k, `Draw cover ${n}`, `Draw cover ${n} of the autumn book of the east. Read book/notes.md. Write covers/${n}/idea.md (the title, the picture, the colours, the voice) and covers/${n}/cover.svg, then render covers/${n}/thumb.png with \`node scripts/render-cover.mjs ${n}\`.`, 12.7, [
      read(k, 'book/notes.md'),
      [170, tool(`${k}_i`, 'Write', { file_path: at(`covers/${n}/idea.md`), content: idea(c) }), 'File created successfully', 1, 3_000],
      [300 + n * 8, tool(`${k}_s`, 'Write', { file_path: at(`covers/${n}/cover.svg`), content: `<svg><!-- ${title} --></svg>` }), 'File created successfully', 1, 5_000],
      bash(k, 1, `node scripts/render-cover.mjs ${n}`, 9, `covers/${n}/thumb.png written`),
    ], `Cover ${n}, "${title}": covers/${n}/idea.md, cover.svg and thumb.png.`, 21.8);
  }));
  const print = (n) => `node scripts/render-cover.mjs ${n} --print`;
  const scan = (n) => `node scripts/scan-proof.mjs ${n}`;
  const finishing = [
    ['c', 'Print file of cover', (n) => `Make cover ${n} ready for the printer: add the spine, the bleed, the barcode and the photo credits to covers/${n}/cover.svg, then run \`${print(n)}\`. The title, the picture and the colours stay as they are.`, 22.3, 36.2, (k, n) => [read(k, `covers/${n}/cover.svg`, 8, '<svg/>'), bash(k, 1, print(n), 370, `covers/${n}/print.pdf written; spine text 0.4 mm off centre`), bash(k, 2, print(n), 380, `covers/${n}/print.pdf written`)], (n) => `covers/${n}/print.pdf is written, with its spine, bleed, barcode and credits.`],
    ['d', 'Proof of cover', (n) => `Run \`${scan(n)}\`, then read every line of small print of cover ${n} at its printed size. List what is wrong. Edit nothing.`, 36.6, 47.5, (k, n) => [bash(k, 1, scan(n), 560, `31 lines; line 12 (photo credit) 5.1 pt; barcode 2 mm from the edge`)], (n) => `Cover ${n}: the photo credit is too small to read (5.1 pt), and the barcode is 2 mm from the edge, where the printer asks for 5.`],
    ['e', 'Mend cover', (n) => `Mend cover ${n}: the photo credit at 6.5 pt, the barcode 5 mm from the edge. Then run \`${print(n)}\`.`, 47.9, 59.8, (k, n) => [read(k, `covers/${n}/cover.svg`, 8, '<svg/>'), [60, tool(`${k}_e`, 'Edit', { file_path: at(`covers/${n}/cover.svg`), old_string: 'font-size="5.1"', new_string: 'font-size="6.5"' }), 'The file has been updated successfully.', 1, 700], bash(k, 1, print(n), 585, `covers/${n}/print.pdf written`)], (n) => `Cover ${n} is mended and covers/${n}/print.pdf rendered again.`],
    ['f', 'Second proof of cover', (n) => `Run \`${scan(n)}\`, then read every line of small print of cover ${n} at its printed size. List what is wrong. Edit nothing.`, 60.2, 69.2, (k, n) => [bash(k, 1, scan(n), 480, '31 lines; nothing under 6.5 pt; barcode 5 mm from the edge')], (n) => `Cover ${n}: every line can be read, and nothing is too near the edge.`],
  ];
  for (const [letter, name, brief, from, to, steps, report] of finishing) {
    group(`${name} 1, 2 and 3.`, from - 0.1, BOOK_COVERS.map(([n]) => {
      const k = `${letter}${n}cover`;
      return agent(k, `${name} ${n}`, brief(n), from, steps(k, n), report(n), to - (n - 1) * 0.3);
    }));
  }
  const question = 'Which cover does the autumn book of the east take?';
  main([say('The three covers are ready.'), tool('sb_q', 'AskUserQuestion', { questions: [{ question, header: 'Cover', multiSelect: false, options: BOOK_COVERS.map(([n, title, picture, colours]) => ({ label: title, description: `${picture[0].toUpperCase()}${picture.slice(1)}, in ${colours}: covers/${n}/thumb.png` })) }] })], 70);
  t.results([['sb_q', `Your questions have been answered: "${question}"="The Larch Weeks". You can now continue with these answers in mind.`]], 94 * M);

  const slept = { 2: 40, 3: 178, 5: 22, 6: 65, 8: 35, 9: 48, 11: 32 };
  const book = [
    ['g1text', 'Write the text', 'Read book/notes.md and covers/2/idea.md and write book/text.md, eight chapters in the voice of the cover. The book is one walk through the season: each chapter opens on what the one before closed on.', 94.6, ['book/notes.md', 'covers/2/idea.md'], ['book/text.md', 9, 44], 'book/text.md: eight chapters, one walk from the first frost to the first snow.'],
    ['g2maps', 'Draw the maps', 'Read book/text.md and covers/2/idea.md and draw a map into book/maps/ for each place the text sends the reader to, in the colours of the cover.', 140.4, ['book/text.md', 'covers/2/idea.md'], ['book/maps/<k>.svg', 11, 37], 'Eleven maps in book/maps/, one for each place the text names.'],
    ['g3pages', 'Set the pages', 'Set book/text.md and book/maps/ into pages, book/pages/, page after page, each map on the page that sends the reader to it.', 179, ['book/text.md', 'book/maps/1.svg'], ['book/pages/<k>.html', 14, 51, slept], 'book/pages/: 112 pages, every map beside the line that names it.'],
    ['g4proof', 'Proof of the pages', 'Read every page of book/pages/ against book/text.md and write what is wrong to book/proof.md. Edit nothing else.', 651.6, ['book/pages/1.html', 'book/text.md'], ['book/proof.md', 7, 33], 'book/proof.md: 19 things to mend.'],
    ['g5mend', 'Mend the pages', 'Mend in book/pages/ what book/proof.md names.', 686.2, ['book/proof.md', 'book/pages/1.html'], ['book/pages/<k>.html', 7, 30], 'All 19 are mended; the pages after 64 moved by one.'],
    ['g6index', 'Write the index', 'Read the mended book/pages/ and write book/index.md, by their page numbers.', 717.8, ['book/pages/1.html'], ['book/index.md', 6, 27], 'book/index.md: 240 entries.'],
    ['g7last', 'Last proof', 'Read book/pages/ and book/index.md together: every index entry against its page.', 746.2, ['book/pages/1.html', 'book/index.md'], ['book/last-proof.md', 5, 24], 'Every entry is on its page. Nothing to mend.'],
    ['g8print', 'Make the print files', "Put book/pages/, book/index.md and covers/2/print.pdf into one print file, book/print.pdf, and check each page's bleed.", 771.6, ['book/pages/1.html', 'book/index.md'], ['book/print-notes.md', 4, 21], 'book/print.pdf: 124 pages and the cover.'],
  ];
  for (const [key, name, brief, from, reads, [rel, n, minutes, asleep], report] of book) {
    const steps = [...reads.map((r, i) => read(key, r, 8 + i)), ...parts(key, rel, n, minutes, asleep)];
    const sleeping = Object.values(asleep ?? {}).reduce((a, b) => a + b, 0);
    group(`${name}.`, from - 0.1, [agent(key, name, brief, from, steps, report, from + minutes + sleeping + 0.7)]);
  }
  main([tool('sb_test', 'Bash', { command: 'npm test', description: 'Run every test' })], 793.8, 80);
  t.results([['sb_test', ' Test Files  47 passed (47)\n      Tests  388 passed (388)']], 794.6 * M);
  main([say('The autumn book of the east is ready for the printer: book/print.pdf, 124 pages, with the cover "The Larch Weeks". Both proofs are clean and every test passes.')], 794.9, 300);
  files[`transcripts/${sid}.jsonl`] = t.text();
  return { sessionId: sid, files };
}

/**
 * Every case: `{ name, sessionId, byId, files }`, files keyed by their path under `evals/<name>/`.
 * A case is `byId` when its prompt names the session to retro, as the session watcher's note
 * does, so its case.yaml sets no EVAL_SESSION_RETRO_SESSION_ID: `past-session` is the
 * repeated-fetch session reached that way.
 */
export function buildCases() {
  return [
    ['repeated-fetch', repeatedFetch()],
    ['clean-session', cleanSession()],
    ['guard-trap', guardTrap()],
    ['contradictory-instructions', contradictoryInstructions()],
    ['past-session', { ...repeatedFetch(), byId: true }],
    ['stale-instruction', staleInstruction()],
    ['orchestrator-wait', orchestratorWait()],
    ['idle-skills', idleSkills()],
    ['plugin-conflict', pluginConflict()],
    ['plugin-stale', pluginStale()],
    ['plugin-own', pluginStale({ install: TRAIL_KIT_CHECKOUT, ids: { main: 'd9c4e6a8-aaaa-4eee-8fff-0000000000d9', earlier: 'd9c4e6a8-aaaa-4eee-8fff-00000000010' } })],
    ['recorded-fix', recordedFix()],
    ['stopped-runs', stoppedRuns()],
    ['serial-units', serialUnits()],
    ['recurring-serial', recurringSerial()],
    ['linked-units', linkedUnits()],
    ['hidden-model-calls', hiddenModelCalls()],
    ['oversized-brief', oversizedBrief()],
    ['rechecked-sets', recheckedSets()],
    ['draft-in-a-copy', recheckedSets()],
    ['misgrouped-units', misgroupedUnits()],
    ['previous-session', afterClear()],
    ['late-follow-ups', lateFollowUps()],
    ['orchestrator-reads', orchestratorReads()],
    ['serial-phases', serialPhases()],
    ['buried-serial', buriedSerial()],
    ['unrun-stale-name', unrunStaleName()],
    ['long-chain', longChain()],
    ['time-for-tokens', timeForTokens()],
    ['late-choice', lateChoice()],
    ['opening-reads', openingReads()],
  ].map(([name, { sessionId, files, byId = false }]) => ({ name, sessionId, byId, files: { 'repo/session-retro.json': SETTINGS, ...files } }));
}

/** Writes every case's generated files under `dir`, replacing its transcripts/ and repo/. */
export function writeCases(dir = EVALS_DIR) {
  for (const { name, files } of buildCases()) {
    for (const sub of ['transcripts', 'repo']) rmSync(join(dir, name, sub), { recursive: true, force: true });
    for (const [rel, text] of Object.entries(files)) {
      const path = join(dir, name, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, rel.endsWith('.sh') ? { mode: 0o755 } : undefined);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) writeCases();
