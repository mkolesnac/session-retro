/**
 * `session-retro ledger` end to end, through the dispatcher, on a ledger written here: the
 * table per command, one command's sessions, --json, an empty ledger and wrong usage.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { projectSlug } from '../../lib/projectRoot.mjs';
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
  return (args) => spawnSync(BIN, ['ledger', ...args], { cwd: work, env, encoding: 'utf8' });
}

const ENTRIES = [
  ...[100e3, 110e3, 90e3, 100e3, 60e3, 50e3].map((c, i) => entry('/check-feed', 20 - i, c)),
  entry('/trail-summary', 3, 40e3, { signals: [{ kind: 'repeated-fetch', text: 'x' }] }),
  entry(null, 2, 500e3),
];

describe('session-retro ledger', () => {
  test('prints each command with its sessions, medians and change', () => {
    const r = project(ENTRIES)([]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('# Session ledger: 8 session(s)');
    const lines = r.stdout.split('\n');
    const feed = lines.find((l) => l.endsWith('/check-feed'));
    expect(feed).toMatch(/^\s+6\s+95k\s+20m\s+10m\s+-48%\s+0%/);
    expect(lines.find((l) => l.endsWith('/trail-summary'))).toMatch(/^\s+1\s+40k .* - /);
    expect(lines.at(-2)).toContain('(opened by a plain message)');
  });

  test('--command lists one command\'s sessions, oldest first', () => {
    const r = project(ENTRIES)(['--command', 'trail-summary']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('# /trail-summary: 1 session(s), oldest first');
    expect(r.stdout).toMatch(/40k\s+20m\s+10m\s+9k\s+repeated-fetch\s+s-\/trail-summary-3/);
    expect(project(ENTRIES)(['--command', 'none']).stdout).toContain('(opened by a plain message): 1 session(s)');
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
  });
});
