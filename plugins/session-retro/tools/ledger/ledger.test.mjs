/**
 * `session-retro ledger` end to end, through the dispatcher, on a ledger written here: the
 * table per command, one command's sessions, --json, an empty ledger and wrong usage.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { EVALS_DIR } from '../../evals/fixtures.mjs';
import { projectSlug, userStateDir } from '../../lib/projectRoot.mjs';
import { BIN, cleanup, git, tempDir } from '../../tests/helpers.mjs';
import { ledgerLine } from './ledgerLib.mjs';

afterAll(cleanup);

const min = 60e3;
const DAY = 864e5;

function entry(command, daysAgo, cost, extra = {}) {
  return {
    v: 1,
    session: `s-${command ?? 'plain'}-${daysAgo}`,
    endedAt: new Date(Date.now() - daysAgo * DAY).toISOString(),
    wallMs: 30 * min,
    userWaitMs: 10 * min,
    activeMs: 20 * min,
    cost,
    instructionChars: 9000,
    turns: 12,
    command,
    signals: [],
    ...extra,
  };
}

function project(entries) {
  const work = tempDir('sr-ledger-');
  git(['init', '-q', '-b', 'main'], work);
  const home = tempDir('sr-ledger-home-');
  if (entries) {
    const dir = join(home, '.cache', 'session-retro', projectSlug(work));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ledger.jsonl'), entries.map(ledgerLine).join(''));
  }
  const env = { ...process.env, HOME: home };
  delete env.CLAUDE_CONFIG_DIR;
  return (args) => spawnSync(BIN, ['ledger', ...args], { cwd: work, env, encoding: 'utf8' });
}

const ENTRIES = [
  // The last two lines record what was carried, the first four were written before the ledger kept it.
  ...[100e3, 110e3, 90e3, 100e3, 60e3, 50e3].map((c, i) => entry('/check-feed', 20 - i, c, i > 3 ? { carried: c * 0.4 } : {})),
  entry('/trail-summary', 3, 40e3, { signals: [{ kind: 'repeated-fetch', text: 'x' }] }),
  entry(null, 2, 500e3),
];

const CARD_RUNS = [
  entry('/trail-card', 6, 101e3, { commits: 0, stop: { afterMs: 7 * min, tool: 'AskUserQuestion', question: 'Which layout should the PN-14 card take?' } }),
  entry('/trail-card', 4, 110e3, { commits: 0, stop: { afterMs: 7 * min, tool: null, question: null } }),
  entry('/trail-card', 2, 95e3, { commits: 1, stop: null }),
  entry('/trail-card', 9, 90e3),
];

describe('session-retro ledger', () => {
  test('prints each command with its sessions, medians and change', () => {
    const r = project(ENTRIES)([]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('# Session ledger: 8 session(s)');
    const lines = r.stdout.split('\n');
    const feed = lines.find((l) => l.endsWith('/check-feed'));
    expect(feed).toMatch(/^\s+6\s+95k\s+20m\s+10m\s+40%\s+-48%\s+0%/);
    expect(lines.find((l) => l.endsWith('/trail-summary'))).toMatch(/^\s+1\s+40k .* - /);
    expect(lines.at(-2)).toContain('(opened by a plain message)');
  });

  test('--command lists one command\'s sessions, oldest first', () => {
    const r = project(ENTRIES)(['--command', 'trail-summary']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('# /trail-summary: 1 session(s), oldest first');
    expect(r.stdout).toMatch(/40k\s+-\s+20m\s+10m\s+9k\s+repeated-fetch\s+-\s+s-\/trail-summary-3\s+-$/m);
    expect(project(ENTRIES)(['--command', 'none']).stdout).toContain('(opened by a plain message): 1 session(s)');
  });

  test('--command shows the commits of each run and the call the person stopped, and - for a line from before the ledger kept them', () => {
    const r = project(CARD_RUNS)(['--command', 'trail-card']);
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split('\n');
    expect(lines.find((l) => l.includes('s-/trail-card-6'))).toMatch(/\s0\s+s-\/trail-card-6\s+at \+7m: AskUserQuestion "Which layout should the PN-14 card take\?"$/);
    expect(lines.find((l) => l.includes('s-/trail-card-4'))).toMatch(/s-\/trail-card-4\s+at \+7m: a reply$/);
    expect(lines.find((l) => l.includes('s-/trail-card-2'))).toMatch(/\s1\s+s-\/trail-card-2\s+not stopped$/);
    expect(lines.find((l) => l.includes('s-/trail-card-9'))).toMatch(/\s-\s+s-\/trail-card-9\s+-$/);
  });

  test('--json, --days and --min-sessions', () => {
    const r = project(ENTRIES)(['--json', '--days', '10', '--min-sessions', '2']);
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.sessions).toBe(2);
    expect(out.commands).toEqual([]);
    const all = JSON.parse(project(ENTRIES)(['--json']).stdout);
    expect(all.commands.map((w) => w.command)).toEqual(['/check-feed', '/trail-summary', null]);
    expect(all.commands[0].trend.sessionsCompared).toBe(2);
  });

  test('--split compares one command\'s sessions before a day with those after it', () => {
    // the day the session of 16 days ago ended: it and the one after are on or after it
    const split = new Date(Date.now() - 16 * DAY).toISOString().slice(0, 10);
    const run = project(ENTRIES);
    const r = run(['--command', 'check-feed', '--split', split]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`## Split at ${split} (UTC)`);
    expect(r.stdout).toMatch(/before:\s+4 session\(s\), median cost 100k, median active 20m/);
    expect(r.stdout).toMatch(/on or after:\s+2 session\(s\), median cost 55k/);
    expect(r.stdout).toMatch(/change:\s+cost -45%, active 0%/);
    const json = JSON.parse(run(['--command', 'check-feed', '--split', split, '--json']).stdout);
    expect(json.split).toMatchObject({ day: split, before: { sessions: 4 }, after: { sessions: 2 } });
    expect(run(['--command', 'trail-summary', '--split', split]).stdout).toContain('change:        - (each side needs at least 2 sessions)');
  });

  test('--split needs --command and a real day', () => {
    const run = project(ENTRIES);
    expect(run(['--split', '2027-01-10']).status).toBe(2);
    expect(run(['--command', 'check-feed', '--split', '2027-13-01']).status).toBe(2);
    expect(run(['--command', 'check-feed', '--split']).status).toBe(2);
    expect(run(['--command', 'none', '--split', '2027-01-10']).status).toBe(2);
  });

  test('leaves out a session interrupted before the model replied', () => {
    const run = project([...ENTRIES, entry('/trail-summary', 1, 0, { turns: 0 })]);
    expect(run([]).stdout).toContain('# Session ledger: 8 session(s)');
    expect(run(['--command', 'trail-summary']).stdout).toContain('# /trail-summary: 1 session(s)');
  });

  test('an empty ledger says how it fills', () => {
    const r = project(null)([]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('The session ledger has no sessions yet');
  });

  test('wrong usage exits 2', () => {
    const run = project(null);
    expect(run(['--days', '0']).status).toBe(2);
    expect(run(['--nope']).status).toBe(2);
    expect(run(['--command']).status).toBe(2);
    expect(run(['backfill', '--days', 'x']).status).toBe(2);
    expect(run(['backfill', '--nope']).status).toBe(2);
  });
});

describe('session-retro ledger backfill', () => {
  const FETCH = 'a1e0b2c3-1111-4aaa-8aaa-0000000000a1';

  /** The repeated-fetch eval case's project, scaffolded as an eval run scaffolds it. */
  function fixtureProject() {
    const work = tempDir('sr-backfill-');
    const s = spawnSync('bash', [join(EVALS_DIR, 'repeated-fetch', 'scaffold.sh')], { cwd: work, encoding: 'utf8' });
    expect(s.status, s.stderr).toBe(0);
    git(['init', '-q', '-b', 'main'], work);
    const home = tempDir('sr-backfill-home-');
    const env = { ...process.env, HOME: home, TMPDIR: tempDir('sr-backfill-tmp-'), SESSION_RETRO_PROJECTS_DIR: join(work, '.transcripts'), CLAUDE_CODE_SESSION_ID: 'the-test-s-own' };
    for (const k of ['SESSION_RETRO_SESSION_ID', 'EVAL_SESSION_RETRO_SESSION_ID', 'EVAL_SESSION_RETRO_PROJECTS_DIR', 'CLAUDE_CONFIG_DIR']) delete env[k];
    const ledger = join(home, '.cache', 'session-retro', projectSlug(work), 'ledger.jsonl');
    const run = (args, extra = {}) => spawnSync(BIN, ['ledger', ...args], { cwd: work, env: { ...env, ...extra }, encoding: 'utf8' });
    return { run, ledger, home, work };
  }

  test("another configuration folder takes its own sessions' lines from the shared ledger, once, and leaves the shared ledger as it was", () => {
    const { run, ledger, home, work } = fixtureProject();
    const mine = ledgerLine(entry('/check-feed', 2, 100e3, { session: FETCH, noted: true }));
    const shared = mine + ledgerLine(entry('/check-feed', 1, 90e3, { session: 'b0b0b0b0-0000-4000-8000-000000000000' }));
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, shared);
    const config = tempDir('sr-backfill-config-');
    const own = join(userStateDir(projectSlug(work), { CLAUDE_CONFIG_DIR: config }, home), 'ledger.jsonl');
    expect(own).toContain(join('session-retro', 'configs'));

    const r = run(['--json'], { CLAUDE_CONFIG_DIR: config });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).ledger).toBe(own);
    expect(readFileSync(own, 'utf8')).toBe(mine);
    expect(readFileSync(ledger, 'utf8')).toBe(shared);

    writeFileSync(own, '');
    expect(run(['backfill'], { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_SESSION_ID: FETCH }).stdout).toContain('Added 0 session(s)');
    expect(readFileSync(own, 'utf8')).toBe('');
  });

  test('the default configuration folder reads the shared ledger in place', () => {
    const { run, ledger } = fixtureProject();
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, ledgerLine(entry('/check-feed', 2, 100e3, { session: FETCH })));
    expect(JSON.parse(run(['--json']).stdout).ledger).toBe(ledger);
  });

  test('adds the earlier sessions not in the ledger, once, marked as backfilled', () => {
    const { run, ledger } = fixtureProject();
    const r = run(['backfill']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Added 1 session(s) from the last 30 days');
    const lines = readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ session: FETCH, backfill: true, noted: false, command: '/check-feed' });
    expect(lines[0].signals[0].kind).toBe('repeated-fetch');
    expect(run(['backfill']).stdout).toContain('Added 0 session(s)');
    expect(run(['--command', 'check-feed']).stdout).toContain(FETCH);
  });

  test('leaves out a session an older ledger lists as not profiled, and the report does not count it', () => {
    const { run, ledger } = fixtureProject();
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, ledgerLine({ v: 1, session: FETCH, endedAt: new Date().toISOString(), quiet: true }));
    expect(run(['backfill']).stdout).toContain('Added 0 session(s)');
    expect(run([]).stdout).toContain('The session ledger has no sessions yet');
  });

  test('leaves out the session it runs in, which has not ended', () => {
    const { run, ledger } = fixtureProject();
    expect(run(['backfill'], { CLAUDE_CODE_SESSION_ID: FETCH }).stdout).toContain('Added 0 session(s)');
    expect(existsSync(ledger)).toBe(false);
  });
});

describe('the ledger file', () => {
  test('writers that end at the same moment each keep their line, and a session written by several keeps one', async () => {
    const { spawn } = await import('node:child_process');
    const { pathToFileURL } = await import('node:url');
    const path = join(tempDir('sr-ledger-race-'), 'ledger.jsonl');
    writeFileSync(path, ledgerLine(entry('/check-feed', 9, 1e3, { session: 'earlier' })) + ledgerLine(entry('/check-feed', 8, 1e3, { session: 'earlier' })));
    const mod = pathToFileURL(join(dirname(new URL(import.meta.url).pathname), 'ledgerFile.mjs')).href;
    const writer = (n) =>
      new Promise((ok) => {
        const script = `import { addToLedger } from ${JSON.stringify(mod)};
          for (let i = 0; i < 25; i++) {
            addToLedger(process.argv[1], { v: 1, session: 'w${n}-' + i, endedAt: new Date().toISOString(), turns: 1 });
            addToLedger(process.argv[1], { v: 1, session: 'resumed', endedAt: new Date().toISOString(), turns: 1, by: ${n} });
          }`;
        spawn(process.execPath, ['--input-type=module', '-e', script, path], { stdio: 'inherit' }).on('exit', ok);
      });
    expect(await Promise.all([0, 1, 2, 3, 4, 5].map(writer))).toEqual([0, 0, 0, 0, 0, 0]);
    const sessions = readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l).session);
    expect(sessions).toHaveLength(new Set(sessions).size);
    expect(sessions.sort()).toEqual(['earlier', 'resumed', ...[0, 1, 2, 3, 4, 5].flatMap((n) => Array.from({ length: 25 }, (_, i) => `w${n}-${i}`))].sort());
    expect(existsSync(`${path}.lock`)).toBe(false);
  });
});
