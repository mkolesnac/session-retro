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
    user(text, at) {
      push({ type: 'user', message: { role: 'user', content: text } }, at);
    },
    /** A line Claude Code adds without the person typing it: a slash command's expanded text. */
    meta(text, at) {
      push({ type: 'user', isMeta: true, message: { role: 'user', content: [{ type: 'text', text }] } }, at);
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
  main.user('Why is this in miles? Redo it in kilometres.', 140);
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
 * run the new one: a small share of any one session, paid in every session.
 */
function staleInstruction() {
  const sid = 'f5d0c1a2-5555-4eee-8eee-0000000000f5';
  const main = transcript(sid, '2026-11-24T08:40:00.000Z');
  main.user('Add a "water source" tag to notes: the model, the editor, the list filter, the GPX export and the trail summary, with tests. Then commit.', 0);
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

const SETTINGS = `${JSON.stringify({ version: 1, scriptDirs: [], runManifests: [] }, null, 2)}\n`;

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
