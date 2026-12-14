/**
 * `session-retro savings` end to end, through the dispatcher: a fix recorded from the profile of
 * a session whose throwaway script earlier sessions also wrote, the report from a ledger written
 * here, and what `add` refuses.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { projectSlug } from '../../lib/projectRoot.mjs';
import { BIN, cleanup, git, tempDir } from '../../tests/helpers.mjs';
import { ledgerLine } from '../ledger/ledgerLib.mjs';

afterAll(cleanup);

const DAY = 864e5;
const NOW = '99999999-0000-4000-8000-000000000001';
const OLD = [1, 2, 3].map((n) => `${String(n).repeat(8)}-0000-4000-8000-000000000001`);
const FEED = 'https://maps.example.org/feed/v3';
const SHOT = [
  "import { chromium } from 'playwright';",
  'const browser = await chromium.launch();',
  'const page = await browser.newPage();',
  'await page.setViewportSize({ width: 390, height: 844 });',
  "await page.goto('http://localhost:4100/trails/pine-ridge');",
  "await page.locator('.elevation-profile').scrollIntoViewIfNeeded();",
  "await page.screenshot({ path: 'trail.png', fullPage: true });",
  'await browser.close();',
].join('\n');

/** A session's transcript: each call is one model call of 100 output tokens (500), answered a second later. */
function transcript(daysAgo, calls) {
  const start = Date.now() - daysAgo * DAY;
  const at = (s) => new Date(start + s * 1000).toISOString();
  const lines = [{ type: 'user', timestamp: at(0), message: { role: 'user', content: 'take a picture of the trail page' } }];
  calls.forEach(([name, input], i) => {
    lines.push({ type: 'assistant', timestamp: at(10 * i + 2), message: { id: `m${i}`, model: 'm', usage: { output_tokens: 100 }, content: [{ type: 'tool_use', id: `t${i}`, name, input }] } });
    lines.push({ type: 'user', timestamp: at(10 * i + 3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'ok' }] } });
  });
  return `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`;
}

const shotCalls = (runs) => [['Write', { file_path: '/tmp/shot.mjs', content: SHOT }], ...Array.from({ length: runs }, () => ['Bash', { command: 'node /tmp/shot.mjs' }])];

function project() {
  const work = tempDir('sr-savings-');
  const home = tempDir('sr-savings-home-');
  const tmp = tempDir('sr-savings-tmp-');
  git(['init', '-q', '-b', 'main'], work);
  mkdirSync(join(work, 'scripts'));
  mkdirSync(join(work, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(work, 'scripts', 'trail-shot.mjs'), '// takes a picture of a trail page\n');
  writeFileSync(join(work, 'README.md'), '# notes\n');
  writeFileSync(join(work, '.claude', 'hooks', 'deploy-guard.sh'), '#!/bin/sh\n');
  git(['add', '-A'], work);
  const dir = join(home, '.claude', 'projects', projectSlug(work));
  const write = (rel, text) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  write(`${NOW}.jsonl`, transcript(0.1, shotCalls(1)));
  OLD.forEach((id, i) => write(`${id}.jsonl`, transcript(5 + i, shotCalls(i + 1))));
  // ordinary sessions, each with a script of its own: the job is not what every session does
  for (let n = 0; n < 8; n++) write(`${n}aaaaaaa-0000-4000-8000-000000000001.jsonl`, transcript(3 + n, [['Write', { file_path: `/tmp/other${n}.mjs`, content: SHOT.replace(/\w+\(/g, (m) => `x${n}${m}`).replace('playwright', `lib${n}`) }]]));
  for (const a of ['a1', 'a2', 'a3']) write(`${OLD[0]}/subagents/agent-${a}.jsonl`, transcript(5, [['WebFetch', { url: FEED }]]));
  const env = { ...process.env, HOME: home, TMPDIR: tmp, CLAUDE_CODE_SESSION_ID: NOW };
  for (const k of ['CLAUDE_CONFIG_DIR', 'SESSION_RETRO_PROJECTS_DIR', 'EVAL_SESSION_RETRO_PROJECTS_DIR', 'SESSION_RETRO_SESSION_ID', 'EVAL_SESSION_RETRO_SESSION_ID']) delete env[k];
  const state = join(home, '.cache', 'session-retro', projectSlug(work));
  return { state, run: (...args) => spawnSync(BIN, args, { cwd: work, env, encoding: 'utf8' }) };
}

const ADD = ['savings', 'add', '--tool', 'scripts/trail-shot.mjs'];

describe('session-retro savings', () => {
  test('records a fix from the profile, and reports what it saved from the ledger', () => {
    const { state, run } = project();
    expect(run('savings').stdout).toContain('No fix is recorded yet.');
    const profile = run('profile');
    expect(profile.status, profile.stderr).toBe(0);
    expect(profile.stdout).toMatch(/\nkind 1: shot\.mjs/);

    const added = run(...ADD, '--kind', '1', '--sessions', OLD.map((id) => id.slice(0, 8)).join(','));
    expect(added.status, added.stderr).toBe(0);
    // 2, 2, 3 and 4 calls of 500: the script written, then run 1, 1, 2 and 3 times
    expect(added.stdout).toContain("Recorded scripts/trail-shot.mjs: 4 of the last 30 days' 12 sessions did the job by hand (shot.mjs), at a median of 1k input-token equivalents");
    const [fix] = readFileSync(join(state, 'fixes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(fix.before.jobs.map((j) => [j.session, j.cost, j.runs])).toEqual([[NOW, 1000, 1], [OLD[0], 1000, 1], [OLD[1], 1500, 2], [OLD[2], 2000, 3]]);

    expect(run('savings', 'add', '--hook', '.claude/hooks/deploy-guard.sh').status).toBe(0);
    const later = (n, over) => ({ v: 1, session: `later-${n}`, startedAt: new Date(Date.now() + n * 60e3).toISOString(), endedAt: new Date(Date.now() + (n + 1) * 60e3).toISOString(), turns: 5, cost: 1, signals: [], tools: [], byHand: [], refusals: [], ...over });
    const used = { tools: [{ tool: 'scripts/trail-shot.mjs', calls: 2, ms: 2000, cost: 200 }] };
    writeFileSync(join(state, 'ledger.jsonl'), [later(1, used), later(2, used), later(3, { refusals: [{ hook: '.claude/hooks/deploy-guard.sh', calls: 2 }] })].map(ledgerLine).join(''));

    const r = run('savings');
    expect(r.status, r.stderr).toBe(0);
    // a third of the sessions did it by hand before: of three later ones, one job, less its runs at 100
    expect(r.stdout).toMatch(/\n\s+3\s+2\s+0\s+1\s+900 to 1k .*scripts\/trail-shot\.mjs\n\s+before: 4 of 12 sessions did the job by hand/);
    expect(r.stdout).toContain('total saved: cost 900 to 1k');
    expect(r.stdout).toMatch(/2 call\(s\) refused in 1 of 3 session\(s\) since \S+ {2}\.claude\/hooks\/deploy-guard\.sh/);
    const data = JSON.parse(run('savings', '--json').stdout);
    expect(data.total.cost).toEqual(data.fixes[0].cost);
  });

  test('finds the sessions in which several agents fetched a page by itself', () => {
    const { state, run } = project();
    const r = run(...ADD, '--fetch', 'https://maps.example.org');
    expect(r.status, r.stderr).toBe(0);
    const fix = JSON.parse(readFileSync(join(state, 'fixes.jsonl'), 'utf8'));
    expect(fix.before).toMatchObject({ kind: 'fetch', sessions: 12, jobs: [{ session: OLD[0], cost: 1000, runs: 2 }] });
    expect(run(...ADD, '--fetch', 'https://weather.example.org').status).toBe(1);
  });

  test('refuses what it could never count, and a fix recorded already unless it is replaced', () => {
    const { run } = project();
    const refused = (args, reason, status = 1) => {
      const r = run('savings', 'add', ...args);
      expect(r.status, args.join(' ')).toBe(status);
      expect(r.stderr).toContain(reason);
    };
    const shot = ['--tool', 'scripts/trail-shot.mjs'];
    refused([...shot, '--kind', '1', '--sessions', '11111111'], 'run session-retro profile first');
    expect(run('profile').status).toBe(0);
    refused(['--tool', 'scripts/gone.mjs', '--fetch', FEED], 'no such file');
    refused(['--tool', 'README.md', '--fetch', FEED], "under none of the project's script folders");
    refused(['--tool', 'trail-kit validate', '--fetch', FEED], "not an installed plugin's tool");
    refused([...shot, '--kind', '7', '--sessions', '11111111'], 'no kind 7');
    refused([...shot, '--kind', '1', '--sessions', '88888888'], 'wrote no script of kind 1');
    refused(['--hook', '.claude/hooks/gone.sh'], 'no such file');
    refused([], '--tool <tool> or --hook <script>', 2);
    refused(shot, 'needs what it replaces', 2);
    refused([...shot, '--kind', '1'], '--kind needs --sessions', 2);
    refused([...shot, '--fetch', 'maps.example.org'], 'starts with http', 2);
    refused(['--hook', 'x.sh', '--fetch', FEED], '--hook takes no other option', 2);
    expect(run('savings', '--days', '3').status).toBe(2);

    expect(run(...ADD, '--fetch', FEED).status).toBe(0);
    refused([...shot, '--fetch', FEED], 'is recorded since');
    expect(run(...ADD, '--fetch', FEED, '--replace').status).toBe(0);
  });
});
