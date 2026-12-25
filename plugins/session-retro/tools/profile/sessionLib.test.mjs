import { describe, expect, it } from 'vitest';

import {
  askAnswers,
  briefOverlap,
  carriedCost,
  callKey,
  carryPrice,
  classifyCommand,
  closingQuestion,
  commandLine,
  commandName,
  commitsOf,
  errorKeyText,
  failCount,
  findCacheRewrites,
  followUpCost,
  findChecksRunAgain,
  findErrorLoops,
  findRepeatedErrors,
  findRepeats,
  headingIn,
  isCommit,
  modelCallsOutside,
  namesEdit,
  normalizeCommand,
  typedWords,
  normalizeUrl,
  openingCommand,
  printedModelCosts,
  profileTranscript,
  promptText,
  refusingHook,
  runEnd,
  selectRun,
  isSessionId,
  sessionToProfile,
  transcriptUsage,
  usageBuckets,
  weightedCost,
} from './sessionLib.mjs';

const usage = { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 20 };

function assistant(id, content, ts = '2025-03-04T10:00:00Z') {
  return JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model: 'model-large', usage, content } });
}
function toolResult(toolUseId, text, ts = '2025-03-04T10:00:05Z', isError = false) {
  return JSON.stringify({
    type: 'user',
    timestamp: ts,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text, is_error: isError }] },
  });
}

describe('usageBuckets / weightedCost', () => {
  it('treats an unsplit cache write as 5-minute', () => {
    expect(usageBuckets(usage)).toEqual({ input: 10, cacheWrite5m: 100, cacheWrite1h: 0, cacheRead: 1000, output: 20 });
  });
  it('uses the reported 1 h split', () => {
    const b = usageBuckets({ ...usage, cache_creation: { ephemeral_1h_input_tokens: 100, ephemeral_5m_input_tokens: 0 } });
    expect(b.cacheWrite1h).toBe(100);
    expect(b.cacheWrite5m).toBe(0);
    expect(weightedCost(b)).toBe(10 + 200 + 100 + 100);
  });
});

describe('carriedCost / transcriptUsage', () => {
  it('prices the context built since the first call, on every later call, as a cache read', () => {
    // 10k, then 30k, then 60k: the later calls send 20k and 50k that the first did not.
    expect(carriedCost([10_000, 30_000, 60_000])).toBe((20_000 + 50_000) * 0.1);
    expect(carriedCost([])).toBe(0);
  });
  it('counts nothing below the start, as after a compaction', () => {
    expect(carriedCost([40_000, 50_000, 12_000])).toBe(10_000 * 0.1);
  });
  it('gives a transcript\'s cost and what it carried, each response once', () => {
    const call = (id, read) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 0, cache_read_input_tokens: read, output_tokens: 0 } } });
    const r = transcriptUsage([call('m1', 1000), call('m2', 3000), call('m2', 3000), '{"type":"user"}']);
    expect(r.cost).toBe(400);
    expect(r.carried).toBe(200);
  });
});

describe('profileTranscript', () => {
  it("times an agent from its own lines, not from the queued commands copied into its transcript at the times the main thread queued them", () => {
    const queued = (ts, prompt) => JSON.stringify({ type: 'attachment', isSidechain: true, timestamp: ts, attachment: { type: 'queued_command', prompt, timestamp: ts } });
    const p = profileTranscript([
      queued('2025-03-04T07:00:00Z', 'Which map style should the guide take?'),
      queued('2025-03-04T09:30:00Z', 'how long until it is done?'),
      JSON.stringify({ type: 'user', isSidechain: true, timestamp: '2025-03-04T10:00:00Z', message: { role: 'user', content: 'Build phase 1 of the trail page.' } }),
      assistant('m1', [{ type: 'text', text: 'Phase 1 is built.' }], '2025-03-04T10:11:00Z'),
    ]);
    expect(p.wallMs).toBe(11 * 60e3);
  });
  it('counts usage once per message id although a response spans several lines', () => {
    const p = profileTranscript([
      assistant('m1', [{ type: 'text', text: 'hi' }]),
      assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }]),
      toolResult('t1', 'x'.repeat(50)),
    ]);
    expect(p.turns).toBe(1);
    expect(p.usage.cacheRead).toBe(1000);
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0].resultChars).toBe(50);
    expect(p.calls[0].durationMs).toBe(5000);
  });

  it('gives each call its share of the model call that made it: cost, and time from the input to the reply', () => {
    const p = profileTranscript([
      JSON.stringify({ type: 'user', timestamp: '2025-03-04T09:59:50Z', message: { role: 'user', content: 'draw the trail' } }),
      assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }]),
      assistant('m1', [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/b' } }]),
      toolResult('t1', 'a'),
      toolResult('t2', 'b'),
      assistant('m2', [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'ls' } }], '2025-03-04T10:00:09Z'),
    ]);
    const turn = weightedCost(usageBuckets(usage));
    expect(p.calls.map((c) => c.cost)).toEqual([turn / 2, turn / 2, turn]);
    expect(p.calls.map((c) => c.modelMs)).toEqual([5000, 5000, 4000]);
    expect(p.calls.reduce((s, c) => s + c.cost, 0)).toBe(p.cost);
  });

  it('records error text, hook blocks and compactions; skips broken lines', () => {
    const p = profileTranscript([
      '{"truncated',
      assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]),
      toolResult('t1', 'BLOCKED: nope', undefined, true),
      JSON.stringify({ type: 'attachment', attachment: { type: 'hook_blocking_error', hookName: 'Stop', blockingError: { blockingError: 'audit first' } } }),
      JSON.stringify({ type: 'system', subtype: 'compact_boundary' }),
    ]);
    expect(p.calls[0].isError).toBe(true);
    expect(p.calls[0].errorText).toBe('BLOCKED: nope');
    expect(p.hookBlocks).toBe(1);
    expect(p.hookBlockSamples[0]).toBe('Stop: audit first');
    expect(p.compactions).toBe(1);
  });

  it('keeps every prompt in order, the first as firstPrompt, and skips meta lines and tool results', () => {
    const say = (content, ts, extra = {}) => JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content }, ...extra });
    const p = profileTranscript([
      say('fix the trail map', '2025-03-04T10:00:00Z'),
      say('<system-reminder>ctx</system-reminder>', '2025-03-04T10:00:01Z', { isMeta: true }),
      assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }], '2025-03-04T10:00:02Z'),
      toolResult('t1', 'body', '2025-03-04T10:00:03Z'),
      say([{ type: 'text', text: 'no, revert that' }], '2025-03-04T10:05:00Z'),
    ]);
    expect(p.firstPrompt).toBe('fix the trail map');
    expect(p.prompts.map((x) => x.text)).toEqual(['fix the trail map', 'no, revert that']);
    expect(p.prompts[1].ts).toBe(Date.parse('2025-03-04T10:05:00Z'));
  });

  it('counts the time from the last assistant line to each typed prompt as waiting on the user', () => {
    const say = (content, ts, extra = {}) => JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content }, ...extra });
    const p = profileTranscript([
      say('fix the trail map', '2025-03-04T10:00:00Z'),
      assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }], '2025-03-04T10:00:02Z'),
      toolResult('t1', 'body', '2025-03-04T10:00:30Z'),
      assistant('m2', [{ type: 'text', text: 'done' }], '2025-03-04T10:01:00Z'),
      say('no, revert that', '2025-03-04T10:05:00Z'),
      assistant('m3', [{ type: 'text', text: 'reverted' }], '2025-03-04T10:05:10Z'),
      say('thanks', '2025-03-04T10:06:10Z'),
    ]);
    expect(p.promptWaitMs).toBe(4 * 60e3 + 60e3);
  });

  it('does not count the wait for a background task\'s notice or another agent\'s message as waiting on the user', () => {
    const say = (content, ts, extra = {}) => JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content }, ...extra });
    const p = profileTranscript([
      say('<command-name>/check-feed</command-name>', '2025-03-04T10:00:00Z', { origin: { kind: 'human' } }),
      assistant('m1', [{ type: 'text', text: 'started the fetch in the background' }], '2025-03-04T10:00:10Z'),
      say('<task-notification> <task-id>b1</task-id> done', '2025-03-04T10:10:00Z', { origin: { kind: 'task-notification' } }),
      assistant('m2', [{ type: 'text', text: 'the feed is in' }], '2025-03-04T10:10:10Z'),
      say('<command-name>/trail-summary</command-name>', '2025-03-04T10:12:10Z', { origin: { kind: 'peer' } }),
      assistant('m3', [{ type: 'text', text: 'ok' }], '2025-03-04T10:12:20Z'),
      say('<task-notification> <task-id>b2</task-id> done', '2025-03-04T10:20:00Z'),
      assistant('m4', [{ type: 'text', text: 'ok' }], '2025-03-04T10:20:10Z'),
      say('thanks', '2025-03-04T10:21:10Z', { origin: { kind: 'human' } }),
    ]);
    expect(p.promptWaitMs).toBe(60e3);
    expect(p.commands.map((c) => c.name)).toEqual(['/check-feed']);
  });

  it('lists the slash commands typed, leaving out built-in ones that answered with their output', () => {
    const say = (content, ts, extra = {}) => JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content }, ...extra });
    const p = profileTranscript([
      say('<command-name>/model</command-name>\n<command-message>model</command-message>', '2025-03-04T10:00:00Z'),
      say('<local-command-stdout>Set model to large</local-command-stdout>', '2025-03-04T10:00:01Z'),
      say('<command-message>check-feed</command-message>\n<command-name>/check-feed</command-name>\n<command-args>v3</command-args>', '2025-03-04T10:00:05Z'),
      say('expanded command text', '2025-03-04T10:00:05Z', { isMeta: true }),
      assistant('m1', [{ type: 'text', text: 'ok' }], '2025-03-04T10:00:10Z'),
      say('<command-name>/session-retro:retro</command-name>', '2025-03-04T10:09:00Z'),
    ]);
    expect(p.commands.map((c) => c.name)).toEqual(['/check-feed', '/session-retro:retro']);
    expect(p.commands[0].ts).toBe(Date.parse('2025-03-04T10:00:05Z'));
  });

  it('keeps each instruction file loaded, at the size it was last loaded', () => {
    const files = (list) => JSON.stringify({ type: 'attachment', timestamp: '2025-03-04T10:00:00Z', attachment: { type: 'instructions', files: list } });
    const p = profileTranscript([
      files([{ path: '/hike/CLAUDE.md', type: 'Project', content: 'x'.repeat(100) }, { path: '/home/u/.claude/CLAUDE.md', type: 'User', content: 'y'.repeat(10) }]),
      files([{ path: '/hike/CLAUDE.md', type: 'Project', content: 'x'.repeat(120) }]),
    ]);
    expect(p.instructionFiles).toEqual([
      { path: '/hike/CLAUDE.md', kind: 'Project', chars: 120 },
      { path: '/home/u/.claude/CLAUDE.md', kind: 'User', chars: 10 },
    ]);
  });
});

describe('a CLAUDE.md attached during the work', () => {
  const nested = JSON.stringify({ type: 'attachment', timestamp: '2025-03-04T10:00:02Z', attachment: { type: 'nested_memory', path: '/hike/app/CLAUDE.md', displayPath: 'app/CLAUDE.md', content: { path: '/hike/app/CLAUDE.md', type: 'Project', content: 'Run `scripts/check-map.sh`.', contentDiffersFromDisk: false } } });
  const bash = assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'bash scripts/check-map.sh' } }], '2025-03-04T10:00:03Z');

  it('is an instruction file of the session, and a text a failed name can stand in', () => {
    const p = profileTranscript([nested, bash, toolResult('t1', 'Exit code 127\nbash: scripts/check-map.sh: No such file or directory', '2025-03-04T10:00:04Z', true)]);
    expect(p.instructionFiles).toEqual([{ path: '/hike/app/CLAUDE.md', kind: 'Project', chars: 27 }]);
    expect(p.calls[0].namedIn).toEqual(['/hike/app/CLAUDE.md']);
  });
  it('is a load of the agent, only where loads are asked for', () => {
    expect(profileTranscript([nested, bash]).loads).toBe(undefined);
    expect(profileTranscript([nested, bash], { loads: true }).loads).toMatchObject([{ path: '/hike/app/CLAUDE.md', how: 'attached later', chars: 28 }]);
  });
});

describe('carryPrice', () => {
  const turn = (context, write, ttl = '5m') => ({ context, cacheWrite5m: ttl === '5m' ? write : 0, cacheWrite1h: ttl === '1h' ? write : 0 });
  it('writes a token once and reads it on each later call', () => {
    expect(carryPrice([turn(1000, 900), turn(1100, 100), turn(1200, 100)])).toBeCloseTo(1.45);
    expect(carryPrice([turn(1000, 900, '1h')])).toBe(2);
    expect(carryPrice([])).toBe(0);
  });
  it('writes it again where a call wrote the context again', () => {
    expect(carryPrice([turn(1000, 900), turn(1100, 1100)])).toBe(2.5);
  });
});

describe('a failed call whose name a text the session was given still uses', () => {
  const meta = (text, ts = '2025-03-04T10:00:01Z') => JSON.stringify({ type: 'user', isMeta: true, timestamp: ts, message: { role: 'user', content: [{ type: 'text', text }] } });
  const instructions = (path, content) => JSON.stringify({ type: 'attachment', attachment: { type: 'instructions', files: [{ path, type: 'Project', content }] } });
  const bash = (id, command, ts) => assistant(`m_${id}`, [{ type: 'tool_use', id, name: 'Bash', input: { command } }], ts);

  it('marks the call and names the skill or the instruction file that names it', () => {
    const p = profileTranscript([
      instructions('/home/ann/trailnotes/CLAUDE.md', 'Before committing, run `scripts/check-offline.sh`.'),
      meta('Base directory for this skill: /home/ann/src/trail-kit/skills/export-gpx\n\n4. Validate it: `trail-kit validate <file>`.'),
      bash('t1', 'trail-kit validate exports/PN-14.gpx', '2025-03-04T10:00:02Z'),
      toolResult('t1', "Exit code 2\ntrail-kit: unknown command 'validate'.", '2025-03-04T10:00:03Z', true),
      bash('t2', 'bash scripts/check-offline.sh', '2025-03-04T10:00:04Z'),
      toolResult('t2', 'Exit code 127\nbash: scripts/check-offline.sh: No such file or directory', '2025-03-04T10:00:05Z', true),
    ]);
    expect(p.calls.map((c) => [c.failedName, c.namedIn])).toEqual([
      ['trail-kit validate', ['skill at /home/ann/src/trail-kit/skills/export-gpx']],
      ['scripts/check-offline.sh', ['/home/ann/trailnotes/CLAUDE.md']],
    ]);
  });

  it('marks a missing name no text names with no source, and leaves other failures alone', () => {
    const p = profileTranscript([
      meta('/trail-summary: Write each distance in kilometres.'),
      bash('t1', 'trailctl export PN-14', '2025-03-04T10:00:02Z'),
      toolResult('t1', 'Exit code 127 zsh: command not found: trailctl', '2025-03-04T10:00:03Z', true),
      bash('t2', 'npm test', '2025-03-04T10:00:04Z'),
      toolResult('t2', 'Exit code 1\n Test Files  1 failed (42)', '2025-03-04T10:00:05Z', true),
    ]);
    expect(p.calls[0]).toMatchObject({ failedName: 'trailctl export', namedIn: [] });
    expect(p.calls[1].failedName).toBeUndefined();
  });
});

describe('cache rewritten after a wait', () => {
  const at = (min) => new Date(Date.parse('2025-03-04T10:00:00Z') + min * 60_000).toISOString();
  const call = (id, min, u, content = [{ type: 'text', text: 'x' }]) =>
    JSON.stringify({ type: 'assistant', timestamp: at(min), message: { id, model: 'model-large', usage: u, content } });
  const living = (ttl, write, read) => ({ input_tokens: 4, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: ttl === '5m' ? write : 0, ephemeral_1h_input_tokens: ttl === '1h' ? write : 0 } });
  const result = (id, min) => JSON.stringify({ type: 'user', timestamp: at(min), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } });
  const spawn = (n) => Array.from({ length: n }, (_, i) => ({ type: 'tool_use', id: `a${i}`, name: 'Agent', input: {} }));

  it('finds a subagent that waited on its agents longer than its 5-minute cache and wrote its context again', () => {
    const p = profileTranscript([
      call('m1', 0, living('5m', 60000, 0)),
      call('m2', 1, living('5m', 2000, 60000), spawn(3)),
      result('a0', 13),
      call('m3', 13.2, living('5m', 63000, 0)),
    ]);
    expect(p.cacheRewrites).toEqual([{ at: Date.parse(at(13.2)), waitMs: 12 * 60_000, lifetime: '5m', written: 63000, extra: Math.round(63000 * 1.15), waitedOn: 'calls', tools: ['Agent', 'Agent', 'Agent'] }]);
  });

  it('counts the wait to the input that started the call, not to the end of the call, and from the last line of the response before it', () => {
    const p = profileTranscript([
      call('m1', 0, living('5m', 60000, 0)),
      call('m1', 2, living('5m', 60000, 0), spawn(1)),
      result('a0', 6.5),
      call('m2', 9, living('5m', 61000, 0)),
    ]);
    expect(p.cacheRewrites).toEqual([]);
  });

  it('reads an hour-long lifetime from the agent\'s own writes, so a 20-minute wait is no rewrite there', () => {
    const p = profileTranscript([
      call('m1', 0, living('1h', 60000, 0)),
      call('m2', 1, living('1h', 2000, 60000), spawn(2)),
      result('a0', 21),
      call('m3', 21.1, living('1h', 1500, 62000)),
    ]);
    expect(p.cacheRewrites).toEqual([]);
  });

  it('names the user\'s reply as what an expired main-thread cache waited on', () => {
    const p = profileTranscript([
      call('m1', 0, living('1h', 50000, 0)),
      JSON.stringify({ type: 'user', timestamp: at(130), origin: { kind: 'human' }, message: { role: 'user', content: 'and now the export' } }),
      call('m2', 130.1, living('1h', 51000, 0)),
    ]);
    expect(p.cacheRewrites).toHaveLength(1);
    expect(p.cacheRewrites[0]).toMatchObject({ waitedOn: 'reply', lifetime: '1h', extra: Math.round(51000 * 1.9) });
  });

  it('leaves out a long wait after which the call wrote only a little: the cache held, or the context is small', () => {
    const turns = [
      { at: 0, requestAt: 0, cacheWrite5m: 60000, cacheWrite1h: 0, context: 60000, tools: [], after: null },
      { at: 60_000, requestAt: 60_000, cacheWrite5m: 2000, cacheWrite1h: 0, context: 62000, tools: ['Bash'], after: null },
      { at: 900_000, requestAt: 890_000, cacheWrite5m: 20000, cacheWrite1h: 0, context: 62000, tools: [], after: null },
    ];
    expect(findCacheRewrites(turns)).toEqual([]);
    expect(findCacheRewrites([{ ...turns[0], context: 8000, cacheWrite5m: 8000 }, { ...turns[2], cacheWrite5m: 8000, context: 8000 }])).toEqual([]);
  });
});

describe('commandName', () => {
  it('reads the command a prompt ran', () => {
    expect(commandName('<command-message>trail-summary</command-message>\n<command-name>/trail-summary</command-name>')).toBe('/trail-summary');
    expect(commandName('summarise the trail')).toBeNull();
  });
});

describe('commandLine', () => {
  it('reads a command as it was typed', () => {
    expect(commandLine('<command-message>check-feed</command-message>\n<command-name>/check-feed</command-name>\n<command-args>v3</command-args>')).toBe('/check-feed v3');
    expect(commandLine('<command-message>trail-summary</command-message>\n<command-name>/trail-summary</command-name>\n<command-args></command-args>')).toBe('/trail-summary');
    expect(commandLine('<command-message>trail-summary</command-message>\n<command-name>/trail-summary</command-name>')).toBe('/trail-summary');
    expect(commandLine('summarise the trail')).toBeNull();
  });
});

describe('promptText', () => {
  it('cuts injected reminders out of a typed message', () => {
    expect(promptText([{ type: 'text', text: '<system-reminder>a\nb</system-reminder>' }, { type: 'text', text: 'that is wrong' }])).toBe('that is wrong');
  });
  it('is null for a tool result, a reminder alone, or a local-command echo', () => {
    expect(promptText([{ type: 'tool_result', tool_use_id: 't', content: 'x' }])).toBeNull();
    expect(promptText('<system-reminder>only</system-reminder>')).toBeNull();
    expect(promptText('<local-command-stdout>ok</local-command-stdout>')).toBeNull();
  });
});

describe('normalisation', () => {
  it('drops fragment, trailing slash and tracking params from URLs', () => {
    expect(normalizeUrl('https://Maps.Example.org/a/?utm_source=x#top')).toBe('https://maps.example.org/a');
  });
  it('makes reruns of one command compare equal', () => {
    expect(normalizeCommand('cd /repo && node x.mjs --a 1 > /tmp/out.txt 2>&1')).toBe('node x.mjs --a 1');
    expect(normalizeCommand('FOO=1 npx vitest run a.test.ts | tail -20')).toBe('npx vitest run a.test.ts');
  });
  it('classifies fetches, type checks, test runs and sleeps, and ignores edits', () => {
    expect(callKey({ name: 'Bash', input: { command: 'curl -s https://maps.example.org/a' } }).kind).toBe('bash-fetch');
    expect(callKey({ name: 'Bash', input: { command: 'npx tsc --noEmit -p .' } }).kind).toBe('bash-typecheck');
    expect(callKey({ name: 'Bash', input: { command: 'npm run test' } }).kind).toBe('bash-test');
    expect(callKey({ name: 'Bash', input: { command: 'sleep 30' } }).kind).toBe('bash-sleep');
    expect(callKey({ name: 'Bash', input: { command: 'node scripts/export/notes.mjs' } }).kind).toBe('bash');
    expect(callKey({ name: 'Edit', input: {} })).toBeNull();
  });
});

describe('bash-script', () => {
  const known = { scriptDirs: ['scripts'], dispatchers: ['plotter'], roots: ['/home/ann/notes'] };

  it('a command that runs a tracked script under a script folder or an installed plugin tool is bash-script', () => {
    expect(classifyCommand('node scripts/export/notes.mjs --out dist', known)).toBe('bash-script');
    expect(classifyCommand('node /home/ann/notes/scripts/export/notes.mjs', known)).toBe('bash-script');
    expect(classifyCommand('plotter render /tmp/x --pages /', known)).toBe('bash-script');
  });

  it('comes after the fetch, type-check, test and sleep kinds, and before plain bash', () => {
    expect(classifyCommand('curl -s https://maps.example.org/a && node scripts/export/notes.mjs', known)).toBe('bash-fetch');
    expect(classifyCommand('npx tsc --noEmit && node scripts/export/notes.mjs', known)).toBe('bash-typecheck');
    expect(classifyCommand('npx vitest run scripts/export/notes.test.mjs', known)).toBe('bash-test');
    expect(classifyCommand('ls scripts', known)).toBe('bash');
    expect(classifyCommand('node other/x.mjs', known)).toBe('bash');
  });

  it('is never used without the project knowledge', () => {
    expect(classifyCommand('node scripts/export/notes.mjs')).toBe('bash');
    expect(callKey({ name: 'Bash', input: { command: 'node scripts/export/notes.mjs' } }).kind).toBe('bash');
    expect(callKey({ name: 'Bash', input: { command: 'node scripts/export/notes.mjs' } }, known).kind).toBe('bash-script');
  });

  it('findRepeats reports the same script call in several agents under that kind', () => {
    const call = (command) => ({ name: 'Bash', input: { command }, resultChars: 50, durationMs: 0 });
    const agents = [
      { id: 'a', calls: [call('node scripts/export/notes.mjs --out dist')] },
      { id: 'b', calls: [call('cd /home/ann/notes && node scripts/export/notes.mjs --out dist')] },
    ];
    expect(findRepeats(agents, { known })).toMatchObject([{ kind: 'bash-script', calls: 2, agentCount: 2 }]);
    expect(findRepeats(agents)).toMatchObject([{ kind: 'bash', calls: 2, agentCount: 2 }]);
  });
});

describe('findRepeats', () => {
  const call = (name, input, resultChars) => ({ name, input, resultChars, durationMs: 0 });
  it('reports a fetch shared by two agents and counts only the repetition', () => {
    const agents = [
      { id: 'a', calls: [call('WebFetch', { url: 'https://x.example/p' }, 100)] },
      { id: 'b', calls: [call('WebFetch', { url: 'https://x.example/p/' }, 100)] },
      { id: 'c', calls: [call('WebFetch', { url: 'https://x.example/other' }, 100)] },
    ];
    const r = findRepeats(agents);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ kind: 'web-fetch', calls: 2, agentCount: 2, repeatedChars: 100 });
  });
  it('reports a call repeated three times inside one agent', () => {
    const r = findRepeats([{ id: 'a', calls: [1, 2, 3].map(() => call('Read', { file_path: '/f' }, 10)) }]);
    expect(r[0]).toMatchObject({ kind: 'read', calls: 3, agentCount: 1 });
  });
});

describe('errors', () => {
  const err = (text, input = { command: 'git status' }) => ({ name: 'Bash', input, isError: true, errorText: text });
  it('finds the same failing call run three times', () => {
    expect(findErrorLoops({ calls: [err('x'), err('x'), err('x')] })).toHaveLength(1);
    expect(findErrorLoops({ calls: [err('x'), err('x')] })).toHaveLength(0);
  });
  it('groups one refusal hit with different inputs across agents', () => {
    const agents = [
      { id: 'a', calls: [err('isolated in the checkout', { command: 'git a' }), err('isolated in the checkout', { command: 'git b' })] },
      { id: 'b', calls: [err('isolated in the checkout', { command: 'git c' })] },
    ];
    expect(findRepeatedErrors(agents)).toEqual([{ key: 'Bash: isolated in the checkout', n: 3, agentCount: 2 }]);
  });
  it('splits one guard by the reason after its path, with paths normalized', () => {
    const refusal = (tree, reason) =>
      err(`This session is isolated in the checkout /home/ann/notes/.trees/${tree}, but this command ${reason}. Refusing to run it.`);
    const agents = [
      { id: 'a', calls: [refusal('one', 'is too complex to verify'), refusal('two-longer-name', 'is too complex to verify')] },
      { id: 'b', calls: [refusal('one', 'runs awk with a program'), refusal('one', 'runs awk with a program'), refusal('one', 'redirects git')] },
    ];
    const groups = findRepeatedErrors(agents);
    expect(groups.map((g) => [g.n, g.agentCount])).toEqual([
      [2, 1],
      [2, 1],
    ]);
    expect(groups[0].key).toContain('checkout <path>, but this command');
    expect(groups.some((g) => g.key.includes('too complex'))).toBe(true);
    expect(groups.some((g) => g.key.includes('runs awk'))).toBe(true);
  });
  it('normalizes absolute paths in error text', () => {
    expect(errorKeyText('cannot read /home/ann/b/c.ts: no such file')).toBe('cannot read <path>: no such file');
    expect(errorKeyText('runs npx with a value computed at runtime (the variable CACHE_DIR) inside')).toBe(
      'runs npx with a value computed at runtime (the variable …) inside',
    );
  });
});

describe('refusingHook', () => {
  it('names the script the refusing hook runs, whatever the path in front of .claude/', () => {
    const hook = (command) => refusingHook(`PreToolUse:Bash hook error: [${command}]: BLOCKED: ask first`);
    expect(hook('bash .claude/hooks/deploy-guard.sh')).toBe('.claude/hooks/deploy-guard.sh');
    expect(hook('cd "$(git rev-parse --show-toplevel || echo "$CLAUDE_PROJECT_DIR")" && node .claude/hooks/check.mjs')).toBe('.claude/hooks/check.mjs');
    expect(hook('"$CLAUDE_PROJECT_DIR"/.claude/hooks/deploy-guard.sh --strict')).toBe('.claude/hooks/deploy-guard.sh');
    expect(hook('python3 ./tools/guard.py')).toBe('tools/guard.py');
    expect(hook('trail-kit guard')).toBe('trail-kit guard');
  });
  it('takes the first word where no command is given, and null for any other error', () => {
    expect(refusingHook('PreToolUse:Bash hook error: deploy-guard: not from a branch')).toBe('deploy-guard');
    expect(refusingHook('Exit code 1')).toBeNull();
    expect(refusingHook(null)).toBeNull();
  });
});

describe('briefOverlap', () => {
  it('is 1 for identical briefs and 0 for unrelated ones', () => {
    const a = 'check every trail marker in section four against the current surveyed route of the ridge';
    expect(briefOverlap(a, a)).toBe(1);
    expect(briefOverlap(a, 'open the settings page on a fresh install and photograph each state shown there')).toBe(0);
  });
});

describe('selectRun', () => {
  const m = (path, mtimeMs, sessions) => ({ path, mtimeMs, sessions });
  it('takes the newest manifest that lists the session with at least one other', () => {
    const manifests = [
      m('runs/a/run.json', 100, ['s1', 's2']),
      m('runs/b/run.json', 300, ['s1', 's3', 's4']),
      m('runs/c/run.json', 500, ['s1']),
      m('runs/d/run.json', 400, ['s9', 's8']),
    ];
    expect(selectRun(manifests, 's1')).toEqual({ path: 'runs/b/run.json', sessions: ['s1', 's3', 's4'] });
  });
  it('breaks a tie on modification time by the later path', () => {
    expect(selectRun([m('runs/a.json', 1, ['s1', 's2']), m('runs/b.json', 1, ['s1', 's3'])], 's1').path).toBe('runs/b.json');
  });
  it('is null when no manifest spans, and ignores a manifest whose sessions is not a list of ids', () => {
    expect(selectRun([m('runs/a.json', 1, ['s1'])], 's1')).toBeNull();
    expect(selectRun([m('runs/a.json', 1, 'oops'), m('runs/b.json', 1, undefined), m('runs/c.json', 1, [1, 2])], 's1')).toBeNull();
    expect(selectRun([], 's1')).toBeNull();
  });
});

describe('the session to profile', () => {
  it('is SESSION_RETRO_SESSION_ID, else its EVAL_ copy, else the session the command runs in', () => {
    expect(sessionToProfile({ SESSION_RETRO_SESSION_ID: 'a', EVAL_SESSION_RETRO_SESSION_ID: 'b', CLAUDE_CODE_SESSION_ID: 'c' })).toBe('a');
    expect(sessionToProfile({ EVAL_SESSION_RETRO_SESSION_ID: 'b', CLAUDE_CODE_SESSION_ID: 'c' })).toBe('b');
    expect(sessionToProfile({ CLAUDE_CODE_SESSION_ID: 'c' })).toBe('c');
    expect(sessionToProfile({})).toBeNull();
  });

  it('is the --session flag before any variable', () => {
    expect(sessionToProfile({ SESSION_RETRO_SESSION_ID: 'a', CLAUDE_CODE_SESSION_ID: 'c' }, 'f')).toBe('f');
    expect(sessionToProfile({ CLAUDE_CODE_SESSION_ID: 'c' }, null)).toBe('c');
  });

  it('takes an id of letters, digits and dashes, never a path', () => {
    expect(isSessionId('11111111-aaaa-4aaa-8aaa-000000000001')).toBe(true);
    for (const bad of ['', '../x', 'a/b', '-a', 'a b', null]) expect(isSessionId(bad), String(bad)).toBe(false);
  });
});

// ── How the run of the opening command ended ─────────────────────────────────

const at = (min) => new Date(Date.parse('2025-03-04T10:00:00Z') + min * 60e3).toISOString();
const typed = (text, min, extra = {}) => JSON.stringify({ type: 'user', timestamp: at(min), ...extra, message: { role: 'user', content: text } });
const cmd = (name, args = '') => `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>${args ? `\n<command-args>${args}</command-args>` : ''}`;
const REFUSED = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
const STOP = [{ type: 'text', text: '[Request interrupted by user for tool use]' }];
const ask = (id, question, min) => assistant(`m-${id}`, [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions: [{ question, header: 'Layout', options: [] }] } }], at(min));

describe('openingCommand', () => {
  const main = (prompts, commands) => ({ prompts, commands });
  it('is the command the first typed prompt ran', () => {
    expect(openingCommand(main([{ ts: 1, text: cmd('check-feed') }], [{ ts: 1, name: '/check-feed' }]))).toBe('/check-feed');
  });
  it('skips a built-in command that came first', () => {
    expect(openingCommand(main([{ ts: 1, text: '<command-name>/model</command-name>' }, { ts: 2, text: cmd('check-feed') }], [{ ts: 2, name: '/check-feed' }]))).toBe('/check-feed');
  });
  it('is null when the session opened with a plain message', () => {
    expect(openingCommand(main([{ ts: 1, text: 'fix the map' }, { ts: 2, text: cmd('commit') }], [{ ts: 2, name: '/commit' }]))).toBeNull();
  });
});

describe('isCommit / commitsOf', () => {
  it('finds a git commit in a shell command, and nothing else', () => {
    for (const c of ['git commit -m "x"', 'git add a && git commit -F msg.txt', 'git -C /hike/notes commit --amend', 'cd x; git commit']) expect(isCommit(c), c).toBe(true);
    for (const c of ['git log --oneline', 'git commit --dry-run', 'echo git committed', 'gitcommit', null]) expect(isCommit(c), String(c)).toBe(false);
  });
  it('counts the Bash calls that made a commit and did not fail', () => {
    const calls = [
      { name: 'Bash', input: { command: 'git commit -m a' }, isError: false },
      { name: 'Bash', input: { command: 'git commit -m b' }, isError: true },
      { name: 'Bash', input: { command: 'npm test' }, isError: false },
      { name: 'Write', input: { file_path: 'git commit' }, isError: false },
    ];
    expect(commitsOf(calls)).toBe(1);
  });
  it('counts only the commits started within the run, when it is given', () => {
    const calls = [5, 15, 25].map((startedAt) => ({ name: 'Bash', input: { command: 'git commit -m x' }, isError: false, startedAt }));
    expect(commitsOf(calls, 10, 20)).toBe(1);
    expect(commitsOf(calls, 10)).toBe(2);
  });
});

describe('typedWords', () => {
  it('drops the blocks an editor or Claude Code wraps around a message', () => {
    expect(typedWords('<ide_opened_file>The user opened card.png.</ide_opened_file>\nThrow it away.')).toBe('Throw it away.');
    expect(typedWords('<browser_instruction># Browser\nrules</browser_instruction> start over')).toBe('start over');
    expect(typedWords('Use a <b>bold</b> name')).toBe('Use a   name');
    expect(typedWords('<ide_opened_file>only this</ide_opened_file>')).toBe('<ide_opened_file>only this</ide_opened_file>');
  });
});

describe('runEnd', () => {
  it('is the question the person stopped, and that the session ended there', () => {
    const p = profileTranscript([
      typed(cmd('trail-card', 'PN-14'), 0),
      ask('q1', 'Which layout should the PN-14 card take?', 7),
      toolResult('q1', REFUSED, at(22), true),
      typed(STOP, 22),
    ]);
    expect(runEnd(p)).toEqual({
      command: '/trail-card',
      at: Date.parse(at(0)),
      until: null,
      stop: { ts: Date.parse(at(7)), tool: 'AskUserQuestion', question: 'Which layout should the PN-14 card take?' },
      next: null,
    });
  });

  it('gives what the person typed next: a message, or the command it ran', () => {
    const lines = [typed(cmd('trail-card'), 0), ask('q1', 'Which layout?', 7), toolResult('q1', REFUSED, at(9), true), typed(STOP, 9)];
    expect(runEnd(profileTranscript([...lines, typed('Throw away what you made for the card.', 10)])).next).toEqual({ ts: Date.parse(at(10)), command: null, text: 'Throw away what you made for the card.' });
    // A retro typed after the stop ends the run: the stop is still the run's.
    const retro = runEnd(profileTranscript([...lines, typed(cmd('session-retro:retro'), 10)]));
    expect(retro.next).toEqual({ ts: Date.parse(at(10)), command: '/session-retro:retro', text: null });
    expect(retro.until).toBe(Date.parse(at(10)));
    // Words an editor wrapped around the message are not what the person typed, even where the block is longer than a prompt's clip.
    expect(runEnd(profileTranscript([...lines, typed('<ide_opened_file>The user opened sheet.png.</ide_opened_file> Start over.', 10)])).next.text).toBe('Start over.');
    const long = profileTranscript([...lines, typed([{ type: 'text', text: `<browser_instruction>${'rule. '.repeat(600)}</browser_instruction>` }, { type: 'text', text: 'Discard this worktree.' }], 10)]);
    expect(long.prompts.at(-1).text).toHaveLength(2000);
    expect(runEnd(long).next.text).toBe('Discard this worktree.');
  });

  it('skips a notice that arrived after the stop', () => {
    const p = profileTranscript([
      typed(cmd('trail-card'), 0),
      ask('q1', 'Which layout?', 7),
      toolResult('q1', REFUSED, at(9), true),
      typed(STOP, 9),
      typed('<task-notification><status>completed</status></task-notification>', 10),
      typed('Start over.', 11),
    ]);
    expect(runEnd(p).next.text).toBe('Start over.');
  });

  it('is a reply the person stopped as it was written, with no call', () => {
    const p = profileTranscript([typed(cmd('trail-card'), 0), assistant('m1', [{ type: 'text', text: 'Drafting…' }], at(2)), typed([{ type: 'text', text: '[Request interrupted by user]' }], 3)]);
    expect(runEnd(p).stop).toEqual({ ts: Date.parse(at(3)), tool: null, question: null });
  });

  it('is the last stop of the run, not one after the next command, and none when nothing was stopped', () => {
    const first = [typed(cmd('trail-card'), 0), ask('q1', 'Which text?', 2), toolResult('q1', REFUSED, at(3), true), typed(STOP, 3), typed('Keep the first text.', 4)];
    const later = [typed(cmd('commit'), 30), ask('q2', 'Commit all files?', 31), toolResult('q2', REFUSED, at(32), true), typed(STOP, 32)];
    const end = runEnd(profileTranscript([...first, ...later]));
    expect(end.stop.question).toBe('Which text?');
    expect(end.next.text).toBe('Keep the first text.');
    const ran = runEnd(profileTranscript([typed(cmd('trail-card'), 0), assistant('m1', [{ type: 'text', text: 'Built and committed.' }], at(9))]));
    expect(ran).toEqual({ command: '/trail-card', at: Date.parse(at(0)), until: null, stop: null, next: null });
  });

  it('is null when no slash command opened the session', () => {
    expect(runEnd(profileTranscript([typed('Fix the map.', 0), ask('q1', 'Which map?', 1), toolResult('q1', REFUSED, at(2), true), typed(STOP, 2)]))).toBeNull();
  });
});

describe('model calls outside the transcripts', () => {
  const bash = (id, command, output, isError = false) => [assistant(`m-${id}`, [{ type: 'tool_use', id, name: 'Bash', input: { command } }]), toolResult(id, output, '2025-03-04T10:00:25Z', isError)];
  const outside = (...calls) => modelCallsOutside([profileTranscript(calls.flat())], { roots: ['/home/ann/trailnotes'] });

  it('reads the cost a command printed: a CLI reply\'s total, a cost field, or an amount on a line that speaks of a model', () => {
    expect(printedModelCosts('sheet1: /tmp/sheet1.md\n2 reading(s), 0 failed · $1.34 at API list prices').map((c) => c.usd)).toEqual([1.34]);
    expect(printedModelCosts('{"total_cost_usd":0.6712,"modelUsage":{"x":{"costUSD":0.6712}}}').map((c) => c.usd)).toEqual([0.6712]);
    expect(printedModelCosts('"costUsd": 0.5,\nsummary $0.50 for 3 tokens').map((c) => c.usd)).toEqual([0.5]);
  });

  it('takes no product price, no price per unit and no paragraph for one', () => {
    expect(printedModelCosts('Map pack: $12.50 a year')).toEqual([]);
    expect(printedModelCosts('claude-opus: $4.00 per million tokens')).toEqual([]);
    expect(printedModelCosts(`The API costs about $0.40 a run. ${'It is billed by the month. '.repeat(10)}`)).toEqual([]);
    expect(printedModelCosts('no amount, 400 tokens')).toEqual([]);
  });

  it('adds them up by the program that printed them, with the cheapest and the dearest command, a failed command included', () => {
    const rows = outside(
      bash('a', 'cd /home/ann/trailnotes && node scripts/cold-read.mjs a=a.png 2>&1 | tail -3', '1 reading(s), 0 failed · $0.66 at API list prices'),
      bash('b', 'node scripts/render.mjs --sheet x; node /home/ann/trailnotes/scripts/cold-read.mjs a=a.png b=b.png', '2 reading(s), 1 failed · $1.34 at API list prices', true),
      bash('c', 'T=/opt/trail-kit/bin/trail-kit; $T describe pic.png', 'described · $0.02 · 900 tokens'),
    );
    expect(rows.map((r) => [r.program, r.calls, Number(r.usd.toFixed(2)), r.ms])).toEqual([
      ['scripts/cold-read.mjs', 2, 2, 50_000],
      ['trail-kit describe', 1, 0.02, 25_000],
    ]);
    expect(rows[0].least.line).toBe('1 reading(s), 0 failed · $0.66 at API list prices');
    expect(rows[0].most.usd).toBe(1.34);
  });

  it('counts no cost twice: one a command only read back, and an exact amount printed before', () => {
    const reply = '{"total_cost_usd":0.67123}';
    const rows = outside(
      bash('a', 'claude -p "Name the symbols" --output-format json > out.json; cat out.json', reply),
      bash('b', 'cat out.json', reply),
      bash('c', 'node scripts/show.mjs out.json', reply),
      bash('d', "node -e 'console.log(1)'", 'was $0.67 at API list prices'),
    );
    expect(rows.map((r) => [r.program, r.calls, r.usd])).toEqual([['claude', 1, 0.67123]]);
  });
});

describe('checks run again', () => {
  const spawn = (id, prompt, at, description = 'Walk set 1') => ({ id, name: 'Agent', input: { description, prompt }, startedAt: at, isError: false });
  const edit = (file, old, text, at) => ({ id: `e${at}`, name: 'Edit', input: { file_path: file, old_string: old, new_string: text }, startedAt: at, isError: false });
  const sub = (id, spawnToolUseId, finalText, cost = 100) => ({ id, spawnToolUseId, finalText, cost, calls: [] });
  const brief = 'Read checks/checker.md and walk set 1 of checks/sets.md.';
  const pass = '| R1.1 | pass |\n- R1.1: glacier.md §2';
  const file = {
    '/t/planner/glacier.md': '# Glacier\n\n## 2. Hazards\n\nRope up.\n\n## 4. Seasons\n\nOpen to mid-October.\n',
    '/t/planner/steps.md': '# Steps\n\n## 2. Weather\n\nOff exposed ground by 13:00.\n',
  };
  const headingOf = (f, text) => headingIn(file[f], text);

  it('keeps the last text a transcript\'s model wrote, and the working folder', () => {
    const p = profileTranscript([
      JSON.stringify({ type: 'user', cwd: '/t', timestamp: '2025-03-04T09:59:50Z', message: { role: 'user', content: brief } }),
      assistant('m1', [{ type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/a' } }]),
      toolResult('t1', 'a'),
      assistant('m2', [{ type: 'text', text: pass }], '2025-03-04T10:00:09Z'),
    ]);
    expect(p.finalText).toBe(pass);
    expect(p.cwd).toBe('/t');
  });

  it('finds the heading a text falls under, and none for a text the file does not hold', () => {
    expect(headingIn(file['/t/planner/glacier.md'], 'Open to mid-October.')).toBe('4. Seasons');
    expect(headingIn(file['/t/planner/glacier.md'], 'Open all year.')).toBeNull();
    expect(headingIn('no heading\nx', 'x')).toBeNull();
  });

  it('tells a report that names an edit\'s section from one that names only its file, by title or number', () => {
    expect(namesEdit('- R1.1: glacier.md §2', '/t/planner/glacier.md', '2. Hazards')).toBe('section');
    expect(namesEdit('glacier.md, Hazards: rope up', '/t/planner/glacier.md', '2. Hazards')).toBe('section');
    expect(namesEdit('- R1.1: glacier.md §2', '/t/planner/glacier.md', '4. Seasons')).toBe('file');
    expect(namesEdit('- R1.1: glacier.md §24', '/t/planner/glacier.md', '2. Hazards')).toBe('file');
    expect(namesEdit('- R1.1: glacier.md §2', '/t/planner/steps.md', '2. Weather')).toBe('no');
    // a list of files, each with its sections: §3 is the coast's
    expect(namesEdit('- R4.1: canyon.md §1 §2, coast.md §3', '/t/planner/canyon.md', '3. Camps')).toBe('file');
    expect(namesEdit('- R4.1: canyon.md §1 §2, coast.md §3', '/t/planner/canyon.md', '2. Hazards')).toBe('section');
    expect(namesEdit('- R4.1: canyon.md §1 §2, coast.md §3', '/t/planner/coast.md', '3. Camps')).toBe('section');
    expect(namesEdit(null, '/t/planner/steps.md', null)).toBe('no');
    expect(namesEdit('see steps.md', '/t/planner/steps.md', null)).toBe('file');
  });

  it('counts the words that say something failed', () => {
    expect(failCount('| R3.1 | fail |\n### R3.1: fail\nR3.1 fails; no failure elsewhere, nothing failing')).toBe(5);
    expect(failCount('all pass')).toBe(0);
    expect(failCount(null)).toBeNull();
  });

  it('gives each run of one brief after the first: its report against the one before, the edits since, and whether it names them', () => {
    const main = {
      id: 'main',
      cost: 50,
      calls: [
        spawn('s1', brief, 1000),
        edit('/t/planner/glacier.md', 'Open to September.', 'Open to mid-October.', 2000),
        spawn('s2', `${brief}\n`, 3000),
        edit('/t/planner/steps.md', 'by 14:00.', 'by 13:00.', 4000),
        edit('/t/planner/glacier.md', 'Rope up.', 'Rope up always.', 4500),
        edit('/t/planner/glacier.md', 'Rope up always.', 'Rope up.', 4600),
        spawn('s3', brief, 5000),
        spawn('other', 'Read checks/rules-check.md.', 5000, 'Rules check'),
      ],
    };
    const agents = [main, sub('a1', 's1', pass, 90), sub('a2', 's2', `${pass} `, 80), sub('a3', 's3', `| R1.1 | fail |\n- R1.1: glacier.md §2`, 70), sub('o', 'other', 'none')];
    const [g, ...rest] = findChecksRunAgain(agents, { headingOf });
    expect(rest).toEqual([]);
    expect(g).toMatchObject({ parent: 'main', label: 'Walk set 1', runs: 3, cost: 240, againCost: 150 });
    expect(g.again).toEqual([
      { run: 2, at: 3000, agent: 'a2', cost: 80, sameReport: true, fails: [0, 0], edited: [{ file: '/t/planner/glacier.md', section: '4. Seasons', named: 'file' }] },
      {
        run: 3,
        at: 5000,
        agent: 'a3',
        cost: 70,
        sameReport: false,
        fails: [0, 1],
        edited: [
          { file: '/t/planner/steps.md', section: '2. Weather', named: 'no' },
          { file: '/t/planner/glacier.md', section: '2. Hazards', named: 'section' },
        ],
      },
    ]);
  });

  it('leaves out a brief started once, a failed edit, and a run whose subagent has no transcript has no report', () => {
    const main = { id: 'main', cost: 0, calls: [spawn('s1', brief, 1), { ...edit('/t/x.md', 'a', 'b', 2), isError: true }, spawn('s2', brief, 3), spawn('u', 'once', 4)] };
    const [g] = findChecksRunAgain([main, sub('a1', 's1', pass)]);
    expect(g.again).toEqual([{ run: 2, at: 3, agent: null, cost: 0, sameReport: null, fails: [0, null], edited: [] }]);
    expect(findChecksRunAgain([main])).toHaveLength(1);
  });
});


describe('messages typed after the first', () => {
  const at = (min) => new Date(Date.parse('2025-03-04T10:00:00Z') + min * 60_000).toISOString();
  const call = (id, min, u) => JSON.stringify({ type: 'assistant', timestamp: at(min), message: { id, model: 'model-large', usage: u, content: [{ type: 'text', text: 'x' }] } });
  const hour = (write, read, output = 50) => ({ input_tokens: 0, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: output, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: write } });
  const typed = (text, min) => JSON.stringify({ type: 'user', timestamp: at(min), message: { role: 'user', content: text } });
  const turn = (write, read, output = 50) => {
    const b = usageBuckets(hour(write, read, output));
    return { buckets: b, cost: weightedCost(b), context: write + read };
  };

  it('prices the calls a late message led to against a fresh session given only the message', () => {
    // 400k built since a 30k start; the message came after the cache lapsed, so its first call writes it all again.
    const r = followUpCost([turn(401_000, 0), turn(1_000, 401_000), turn(1_000, 402_000)], { start: 30_000, before: 400_000, lifetime: '1h' });
    expect(r).toMatchObject({ calls: 3, carriedIn: 370_000, cost: Math.round(401_000 * 2 + 250 + 2_000 + 40_100 + 250 + 2_000 + 40_200 + 250) });
    // Fresh: the first call writes 31k, the others read 31k and 32k.
    const fresh = 31_000 * 2 + 250 + 2_000 + 3_100 + 250 + 2_000 + 3_200 + 250;
    expect(r.freshSaves).toBe(Math.round(r.cost - fresh));
  });

  it('saves little where the session had built little, and nothing where a fresh start would cost more', () => {
    expect(followUpCost([turn(1_000, 40_000)], { start: 38_000, before: 40_000 }).freshSaves).toBe(0);
    expect(followUpCost([], { start: 30_000, before: 400_000 })).toMatchObject({ calls: 0, freshSaves: 0 });
  });

  it('puts each typed message\'s calls and their fresh figure on the prompt, up to the next typed message', () => {
    const p = profileTranscript([
      typed('/trip-guide PN-14', 0),
      call('m1', 0.1, hour(30_000, 0)),
      call('m2', 5, hour(370_000, 30_000)),
      typed('commit the changes', 900),
      call('m3', 900.1, hour(401_000, 0)),
      call('m4', 900.5, hour(1_000, 401_000)),
      typed('merge it into main', 903),
      call('m5', 903.1, hour(1_000, 402_000)),
    ]);
    expect(p.prompts.map((x) => [x.text, x.calls, x.carriedIn])).toEqual([
      ['/trip-guide PN-14', undefined, undefined],
      ['commit the changes', 2, 370_000],
      ['merge it into main', 1, 372_000],
    ]);
    expect(p.prompts[1].freshSaves).toBeGreaterThan(700_000);
    // One warm read of 402k costs less than a fresh session writing its own 31k at the hour's price.
    expect(p.prompts[2].freshSaves).toBe(0);
  });
});

describe('the owner\'s answers to the model\'s questions', () => {
  const at = (min) => new Date(Date.parse('2025-03-04T10:00:00Z') + min * 60_000).toISOString();
  const hour = (write, read) => ({ input_tokens: 0, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: write } });
  const ask = (min, u) => JSON.stringify({ type: 'assistant', timestamp: at(min), message: { id: `m${min}`, model: 'model-large', usage: u, content: [{ type: 'tool_use', id: `q${min}`, name: 'AskUserQuestion', input: { questions: [{ question: 'Which layout?', header: 'Layout', options: [] }] } }] } });
  const answer = (askMin, min, text, toolUseResult) => JSON.stringify({ type: 'user', timestamp: at(min), ...(toolUseResult ? { toolUseResult } : {}), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `q${askMin}`, content: text }] } });
  const call = (id, min, u) => JSON.stringify({ type: 'assistant', timestamp: at(min), message: { id, model: 'model-large', usage: u, content: [{ type: 'text', text: 'x' }] } });

  it('reads the answers from the line\'s toolUseResult, else from the result\'s text', () => {
    expect(askAnswers({ answers: { 'Who reads it first?': 'Hikers planning a trip', 'Which look?': 'Bold' } }, '')).toBe('Hikers planning a trip · Bold');
    expect(askAnswers(null, 'Your questions have been answered: "Which layout?"="Ridge map", "Keep the photo?"="Yes, with a \\"credit\\"". You can now continue.')).toBe('Ridge map · Yes, with a \\"credit\\"');
    expect(askAnswers(null, "The user doesn't want to proceed with this tool use.")).toBeNull();
  });

  it('keeps each answer with its time and wait, and names the answer as what a lapsed cache waited on', () => {
    const p = profileTranscript([
      call('m0', 0, hour(60_000, 0)),
      ask(1, hour(1_000, 60_000)),
      answer(1, 80, 'Your questions have been answered: "Which layout?"="Ridge map". You can now continue.'),
      call('m2', 80.1, hour(62_000, 0)),
    ]);
    expect(p.answers).toEqual([{ ts: Date.parse(at(80)), words: 'Ridge map', waitMs: 79 * 60_000 }]);
    expect(p.cacheRewrites).toHaveLength(1);
    expect(p.cacheRewrites[0].waitedOn).toBe('reply');
  });

  it('keeps a background task\'s notice out of the typed messages', () => {
    const p = profileTranscript([
      JSON.stringify({ type: 'user', timestamp: at(0), origin: { kind: 'human' }, message: { role: 'user', content: '/trip-guide PN-14' } }),
      call('m0', 0.1, hour(30_000, 0)),
      JSON.stringify({ type: 'user', timestamp: at(5), origin: { kind: 'task-notification' }, message: { role: 'user', content: '<task-notification> <task-id>a1</task-id> done' } }),
      call('m1', 5.1, hour(2_000, 30_000)),
    ]);
    expect(p.prompts.map((x) => [x.notice ?? false, x.calls])).toEqual([[false, undefined], [true, undefined]]);
  });
});

describe('silent stretches and the questions replies end on', () => {
  const at = (m) => new Date(Date.parse('2026-11-30T09:00:00Z') + m * 60e3).toISOString();
  const user = (m, content) => ({ type: 'user', timestamp: at(m), message: { role: 'user', content } });
  const reply = (m, id, text, out = 10) => ({ type: 'assistant', timestamp: at(m), message: { id, model: 'claude-opus-5-5', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: out } } });
  it('keeps each stretch of five minutes or more without a line, with what ended it', () => {
    const p = profileTranscript([user(0, 'write the guide'), reply(12, 'a', 'Done. Which trail is next?', 9_000), user(40, 'PN-12'), reply(45, 'b', 'Done.')]);
    expect(p.quiet.map((q) => [(q.to - q.from) / 60e3, q.out, q.idle])).toEqual([[12, 9_000, false], [28, 0, true], [5, 10, false]]);
    expect(p.prompts.map((x) => x.replyTo)).toEqual([undefined, 'Which trail is next?']);
  });
  it('takes a silence after a finished reply as idle, whatever line ends it', () => {
    const done = { ...reply(1, 'a', 'Done.') };
    done.message.stop_reason = 'end_turn';
    const p = profileTranscript([user(0, 'check it'), done, { type: 'attachment', timestamp: at(30), attachment: { type: 'date' } }, user(30, 'check it again'), reply(50, 'b', 'Done.')]);
    expect(p.quiet.map((q) => q.idle)).toEqual([true, false]);
  });
  it('takes a silence after a subagent handed its report back as idle, and one a meta line ends', () => {
    const call = (m, id, name) => ({ type: 'assistant', timestamp: at(m), message: { id: `m${id}`, stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input: {} }], usage: { input_tokens: 1, output_tokens: 10 } } });
    const result = (m, id) => user(m, [{ type: 'tool_result', tool_use_id: id, content: 'ok' }]);
    const again = (m) => ({ ...user(m, [{ type: 'text', text: 'Check the page once more.' }]), isMeta: true });
    const p = profileTranscript([user(0, 'check it'), call(1, 'h1', 'SubagentHandback'), result(1, 'h1'), { type: 'attachment', timestamp: at(20), attachment: { type: 'date' } }, again(20), call(21, 'r1', 'Read'), result(21, 'r1'), again(40), call(41, 'r2', 'Read'), result(60, 'r2')]);
    expect(p.quiet.map((q) => q.idle)).toEqual([true, true, false]);
  });
  it('reads the question of the last paragraph alone', () => {
    expect(closingQuestion('Why two maps? Each has its own scale.\n\nThe maps are drawn.')).toBeNull();
    expect(closingQuestion('The maps are drawn.\n\n**Shall I print them?** It takes a minute.')).toBe('Shall I print them?');
    expect(closingQuestion('See https://trails.example/list?page=2 for the rest.')).toBeNull();
    expect(closingQuestion('')).toBeNull();
  });
});
