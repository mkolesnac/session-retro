/**
 * The watcher end to end, through the dispatcher, on the eval cases' fixture projects
 * (scaffolded as an eval run scaffolds them): `check` keeps a note for repeated-fetch and none
 * for clean-session, `session-start` shows a note once, and `session-end` returns at once and
 * leaves the profiling to a detached process.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { EVALS_DIR } from '../../evals/fixtures.mjs';
import { projectSlug } from '../../lib/projectRoot.mjs';
import { BIN, cleanup, git, PLUGIN_ROOT, tempDir } from '../../tests/helpers.mjs';

afterAll(cleanup);

const FETCH = 'a1e0b2c3-1111-4aaa-8aaa-0000000000a1';
const CLEAN = 'c1ea0d00-2222-4bbb-8bbb-0000000000c1';

function project(caseName) {
  const work = tempDir('sr-watch-');
  const s = spawnSync('bash', [join(EVALS_DIR, caseName, 'scaffold.sh')], { cwd: work, encoding: 'utf8' });
  expect(s.status, s.stderr).toBe(0);
  git(['init', '-q', '-b', 'main'], work);
  const home = tempDir('sr-watch-home-');
  const env = { ...process.env, HOME: home, TMPDIR: tempDir('sr-watch-tmp-'), SESSION_RETRO_PROJECTS_DIR: join(work, '.transcripts'), CLAUDE_CODE_SESSION_ID: 'the-test-s-own' };
  for (const k of ['SESSION_RETRO_SESSION_ID', 'EVAL_SESSION_RETRO_SESSION_ID', 'EVAL_SESSION_RETRO_PROJECTS_DIR', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_OPTION_WATCH', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_ENTRYPOINT']) delete env[k];
  const watchDir = join(home, '.cache', 'session-retro', projectSlug(work), 'watch');
  const watch = (args, input = null, extra = {}) => spawnSync(BIN, ['watch', ...args], { cwd: work, env: { ...env, ...extra }, encoding: 'utf8', input: input === null ? '' : JSON.stringify(input) });
  return { work, watchDir, watch };
}

describe('the off switch', () => {
  test('the plugin option watch is on by default, a boolean the user sets in /config', () => {
    const { userConfig } = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
    expect(userConfig.watch).toMatchObject({ type: 'boolean', default: true });
  });

  test('the option off: no note is made when a session ends, and none is shown when one starts', async () => {
    const { work, watchDir, watch } = project('repeated-fetch');
    const off = { CLAUDE_PLUGIN_OPTION_WATCH: 'false' };
    expect(watch(['session-end'], { session_id: FETCH, cwd: work }, off).status).toBe(0);
    await new Promise((ok) => setTimeout(ok, 1500));
    expect(existsSync(join(watchDir, 'notes'))).toBe(false);
    watch(['check', '--session', FETCH]);
    expect(watch(['session-start'], { session_id: 'x', cwd: work, source: 'startup' }, off).stdout).toBe('');
    expect(readdirSync(join(watchDir, 'notes'))).toEqual([`${FETCH}.json`]);
  });
});

describe('the plugin\'s hooks', () => {
  const { hooks } = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'hooks', 'hooks.json'), 'utf8'));

  test('call the watcher through the dispatcher when a session ends and when one starts afresh', () => {
    const command = (groups) => groups.flatMap((m) => m.hooks.map((h) => h.command));
    expect(command(hooks.SessionEnd)).toEqual(['"${CLAUDE_PLUGIN_ROOT}/cli/session-retro" watch session-end']);
    expect(command([hooks.SessionStart[0]])).toEqual(['"${CLAUDE_PLUGIN_ROOT}/cli/session-retro" watch session-start']);
    // a resumed or compacted session already saw its notes when it started
    expect(hooks.SessionStart[0].matcher).toBe('startup|clear');
    expect(Object.keys(hooks).sort()).toEqual(['SessionEnd', 'SessionStart']);
  });

  test('put the dispatcher on the PATH at every kind of start, and the plugin has no bin/, which claude.ai refuses', () => {
    expect(existsSync(join(PLUGIN_ROOT, 'bin'))).toBe(false);
    const [, path] = hooks.SessionStart;
    expect(path.matcher).toBeUndefined();
    const envFile = join(tempDir('sr env-'), 'hook.sh');
    writeFileSync(envFile, 'export KEPT=1\n');
    const start = (env) => spawnSync('sh', ['-c', path.hooks[0].command], { env: { PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, ...env }, encoding: 'utf8' });
    expect(start({ CLAUDE_ENV_FILE: envFile })).toMatchObject({ status: 0, stdout: '', stderr: '' });
    // resumed or compacted: the same file again, which gets no second line
    expect(start({ CLAUDE_ENV_FILE: envFile })).toMatchObject({ status: 0, stdout: '', stderr: '' });
    expect(readFileSync(envFile, 'utf8').match(/export PATH/g)).toHaveLength(1);
    const found = spawnSync('bash', ['-c', `. "${envFile}"; echo "$KEPT"; command -v session-retro; command -v ls`], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    expect(found.stdout.split('\n').slice(0, 2)).toEqual(['1', join(PLUGIN_ROOT, 'cli', 'session-retro')]);
    expect(found.stdout).toMatch(/\/ls\n$/);
    // a Claude Code that gives no such file: nothing to do, and nothing said
    expect(start({})).toMatchObject({ status: 0, stdout: '', stderr: '' });
  });
});

describe('session-retro watch', () => {
  test('check lints the project, and session-start shows a new broken name once', () => {
    const { work, watchDir, watch } = project('clean-session');
    writeFileSync(join(work, 'CLAUDE.md'), `${existsSync(join(work, 'CLAUDE.md')) ? readFileSync(join(work, 'CLAUDE.md'), 'utf8') : ''}\nSee @docs/no-such-guide.md for the format.\n`);
    expect(watch(['check', '--session', CLEAN]).status).toBe(0);
    expect(readFileSync(join(watchDir, 'log'), 'utf8')).toContain('lint: 1 new broken name(s)');
    const start = JSON.parse(watch(['session-start'], { session_id: 'a-new-session', cwd: work, source: 'startup' }).stdout);
    expect(start.systemMessage).toContain('names @docs/no-such-guide.md: docs/no-such-guide.md does not exist');
    expect(start.hookSpecificOutput.additionalContext).toContain('Do not edit these on your own.');
    expect(watch(['session-start'], { session_id: 'another', cwd: work, source: 'startup' }).stdout).toBe('');
    // still broken at the next end: not shown again
    expect(watch(['check', '--session', CLEAN]).status).toBe(0);
    expect(existsSync(join(watchDir, 'broken.json'))).toBe(false);
    expect(watch(['session-start'], { session_id: 'a-third', cwd: work, source: 'startup' }).stdout).toBe('');
  });


  test('check keeps a note for a session with avoidable work, and session-start shows it once', () => {
    const { work, watchDir, watch } = project('repeated-fetch');
    const r = watch(['check', '--session', FETCH]);
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const note = JSON.parse(readFileSync(join(watchDir, 'notes', `${FETCH}.json`), 'utf8'));
    expect(note.signals[0].kind).toBe('repeated-fetch');
    expect(readFileSync(join(watchDir, 'log'), 'utf8')).toContain(`${FETCH} noted: repeated-fetch`);

    const start = watch(['session-start'], { session_id: 'a-new-session', cwd: work, source: 'startup', hook_event_name: 'SessionStart' });
    expect(start.status).toBe(0);
    const out = JSON.parse(start.stdout);
    expect(out.systemMessage).toContain(FETCH);
    expect(out.hookSpecificOutput.additionalContext).toContain('3 agents fetched the same source');
    expect(readdirSync(join(watchDir, 'notes'))).toEqual([]);
    expect(watch(['session-start'], { session_id: 'another', cwd: work, source: 'startup' }).stdout).toBe('');
  });

  test('a session with no person in it shows no note and leaves it for the next one with a person', () => {
    const { work, watchDir, watch } = project('repeated-fetch');
    expect(watch(['check', '--session', FETCH]).status).toBe(0);
    const start = (session_id, env) => watch(['session-start'], { session_id, cwd: work, source: 'startup' }, env);
    const nightly = start('a-nightly-job', { CLAUDE_CODE_SESSION_ATTENDED: '0' });
    expect(nightly.status).toBe(0);
    expect(nightly.stdout).toBe('');
    expect(readdirSync(join(watchDir, 'notes'))).toEqual([`${FETCH}.json`]);
    expect(JSON.parse(start('a-person-s', { CLAUDE_CODE_SESSION_ATTENDED: '1' }).stdout).systemMessage).toContain(FETCH);
    expect(readdirSync(join(watchDir, 'notes'))).toEqual([]);
  });

  test('two runs of one job are shown as one note, and both are used up', () => {
    const { work, watchDir, watch } = project('repeated-fetch');
    const again = 'a1e0b2c3-1111-4aaa-8aaa-0000000000a2';
    const [dir] = readdirSync(join(work, '.transcripts'), { recursive: true }).filter((f) => f.endsWith(`${FETCH}.jsonl`)).map((f) => join(work, '.transcripts', f, '..'));
    cpSync(join(dir, `${FETCH}.jsonl`), join(dir, `${again}.jsonl`));
    cpSync(join(dir, FETCH), join(dir, again), { recursive: true });
    for (const id of [FETCH, again]) expect(watch(['check', '--session', id]).status).toBe(0);
    expect(readdirSync(join(watchDir, 'notes'))).toHaveLength(2);
    const { systemMessage } = JSON.parse(watch(['session-start'], { session_id: 'x', cwd: work, source: 'startup' }).stdout);
    expect(systemMessage).toContain(again);
    expect(systemMessage).not.toContain(FETCH);
    expect(systemMessage).toContain('the newest of 2 sessions');
    expect(readdirSync(join(watchDir, 'notes'))).toEqual([]);
  });

  test('session-start drops a note whose session has no transcript here, without showing it', () => {
    const { work, watchDir, watch } = project('repeated-fetch');
    expect(watch(['check', '--session', FETCH]).status).toBe(0);
    const elsewhere = { SESSION_RETRO_PROJECTS_DIR: join(work, '.no-transcripts') };
    expect(watch(['session-start'], { session_id: 'a-new-session', cwd: work, source: 'startup' }, elsewhere).stdout).toBe('');
    expect(readdirSync(join(watchDir, 'notes'))).toEqual([]);
  });

  test('check keeps no note for a session whose cost was the work', () => {
    const { watchDir, watch } = project('clean-session');
    expect(watch(['check', '--session', CLEAN]).status).toBe(0);
    expect(existsSync(join(watchDir, 'notes'))).toBe(false);
    expect(readFileSync(join(watchDir, 'log'), 'utf8')).toContain(`${CLEAN} nothing to note`);
  });

  test('check adds every profiled session to the ledger, noted or not', () => {
    for (const [caseName, session, noted] of [['repeated-fetch', FETCH, true], ['clean-session', CLEAN, false]]) {
      const { watchDir, watch } = project(caseName);
      expect(watch(['check', '--session', session]).status).toBe(0);
      const lines = readFileSync(join(watchDir, '..', 'ledger.jsonl'), 'utf8').trim().split('\n');
      expect(lines).toHaveLength(1);
      const entry = JSON.parse(lines[0]);
      expect(entry).toMatchObject({ v: 1, session, noted, ranRetro: false });
      expect(entry.cost).toBeGreaterThan(0);
      expect(entry.signals.length > 0).toBe(noted);
    }
  });

  test('a session that ends twice (resumed, then ended again) keeps one ledger line, the later one', () => {
    const { watchDir, watch } = project('repeated-fetch');
    const ledger = join(watchDir, '..', 'ledger.jsonl');
    expect(watch(['check', '--session', FETCH]).status).toBe(0);
    const first = JSON.parse(readFileSync(ledger, 'utf8'));
    expect(watch(['check', '--session', FETCH]).status).toBe(0);
    const lines = readFileSync(ledger, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(Date.parse(JSON.parse(lines[0]).endedAt)).toBeGreaterThanOrEqual(Date.parse(first.endedAt));
  });

  test('session-end returns within the hook budget and the detached check writes the note', async () => {
    const { work, watchDir, watch } = project('repeated-fetch');
    const t0 = Date.now();
    const r = watch(['session-end'], { session_id: FETCH, cwd: work, hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
    expect(r.status).toBe(0);
    expect(Date.now() - t0).toBeLessThan(1500);
    const path = join(watchDir, 'notes', `${FETCH}.json`);
    for (let i = 0; i < 100 && !existsSync(path); i++) await new Promise((ok) => setTimeout(ok, 50));
    expect(existsSync(path)).toBe(true);
  });

  test('a /clear: session-end keeps the session it ended, session-start the one it started, and profile --previous in the new one finds the old one', () => {
    const { work, watchDir, watch } = project('clean-session');
    expect(watch(['session-start'], { session_id: 'the-fresh-one', cwd: work, source: 'clear' }).status).toBe(0);
    expect(watch(['session-end'], { session_id: CLEAN, cwd: work, reason: 'clear' }).status).toBe(0);
    expect(watch(['session-end'], { session_id: 'another-ended', cwd: work, reason: 'prompt_input_exit' }).status).toBe(0);
    const clears = readFileSync(join(watchDir, 'clears.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(clears.map(({ event, session }) => [event, session])).toEqual([['start', 'the-fresh-one'], ['end', CLEAN]]);
    const env = { ...process.env, HOME: join(watchDir, '..', '..', '..', '..'), SESSION_RETRO_PROJECTS_DIR: join(work, '.transcripts'), CLAUDE_CODE_SESSION_ID: 'the-fresh-one' };
    delete env.EVAL_SESSION_RETRO_SESSION_ID;
    delete env.SESSION_RETRO_SESSION_ID;
    const r = spawnSync(BIN, ['profile', '--previous'], { cwd: work, env, encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.stdout.split('\n').slice(0, 2)).toEqual([`# Session ${CLEAN}`, expect.stringMatching(/^previous session: the one the \/clear that started this session ended, at /)]);
  });

  test('session-start drops the clears too old to link two sessions', () => {
    const { work, watchDir, watch } = project('clean-session');
    mkdirSync(watchDir, { recursive: true });
    writeFileSync(join(watchDir, 'clears.jsonl'), `${JSON.stringify({ event: 'end', session: 'long-ago', at: Date.now() - 15 * 864e5 })}\n${JSON.stringify({ event: 'end', session: 'yesterday', at: Date.now() - 864e5 })}\n`);
    expect(watch(['session-start'], { session_id: 'x', cwd: work, source: 'startup' }).status).toBe(0);
    expect(readFileSync(join(watchDir, 'clears.jsonl'), 'utf8')).not.toContain('long-ago');
    expect(readFileSync(join(watchDir, 'clears.jsonl'), 'utf8')).toContain('yesterday');
  });

  test('a cwd that no longer exists (a removed worktree) falls back to the folder above it', () => {
    const { work, watchDir, watch } = project('repeated-fetch');
    watch(['check', '--session', FETCH]);
    const start = watch(['session-start'], { session_id: 'x', cwd: join(work, '.claude', 'worktrees', 'gone'), source: 'startup' });
    expect(JSON.parse(start.stdout).systemMessage).toContain(FETCH);
    expect(readdirSync(join(watchDir, 'notes'))).toEqual([]);
  });

  test('the hooks never fail the session; check and an unknown subcommand are used wrongly', () => {
    const { watch } = project('clean-session');
    expect(watch(['session-end'], 'not json').status).toBe(0);
    expect(watch(['session-start']).status).toBe(0);
    expect(watch(['check', '--session', '../x']).status).toBe(2);
    expect(watch(['nope']).status).toBe(2);
    expect(watch(['check', '--session', 'no-such-session']).status).toBe(1);
  });
});
