/**
 * `session-retro lint` end to end, through the dispatcher, on a notes-app project made here:
 * one broken name of each kind, a line about a rename, a skill the latest sessions never
 * listed, the session ledger's count, --json, and the same project outside git.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { projectSlug } from '../../lib/projectRoot.mjs';
import { BIN, cleanup, git, tempDir } from '../../tests/helpers.mjs';

afterAll(cleanup);

function write(root, path, text, mode = null) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
  if (mode) chmodSync(join(root, path), mode);
}

const CLAUDE_MD = [
  '# trailnotes',
  '',
  'Check offline support with `bash scripts/check-offline.sh` before a commit.',
  'Run the route tests:',
  '',
  '```sh',
  'npm run test:trails',
  '```',
  '',
  '@docs/trail-format.md',
  '',
  'Learnings go through /capture-learnings.',
  '`scripts/old-export.sh` was removed; exports run in the app.',
  'Reports go to `out/new-report.md`.',
  '',
].join('\n');

function project() {
  const root = tempDir('sr-lint-');
  git(['init', '-q', '-b', 'main'], root);
  write(root, 'package.json', JSON.stringify({ name: 'trailnotes', scripts: { test: 'vitest', 'test:routes': 'vitest routes' } }));
  write(root, 'scripts/check-offline.sh', '#!/bin/sh\n', 0o755);
  write(root, 'scripts/old-export.sh', '#!/bin/sh\n', 0o755);
  write(root, '.claude/commands/capture-learnings.md', '# Capture\n');
  write(root, '.claude/hooks/no-main-edits.sh', '#!/bin/sh\n', 0o644);
  write(root, '.claude/skills/trail-map/SKILL.md', '---\nname: trail-map\ndescription: Draw the map of a trail from its notes\n---\nbody\n');
  write(root, '.claude/skills/weather/SKILL.md', '---\nname: weather\ndescription: The forecast for a trail\n---\nbody\n');
  write(
    root,
    '.claude/settings.json',
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/prod-guard.sh' }, { type: 'command', command: '.claude/hooks/no-main-edits.sh' }] }] } }),
  );
  write(root, 'evals/sample/CLAUDE.md', 'Run `npm run nothing-here`.\n');
  git(['add', '-A'], root);
  git(['commit', '-q', '-m', 'start'], root);
  mkdirSync(join(root, 'tools/checks'), { recursive: true });
  git(['mv', 'scripts/check-offline.sh', 'tools/checks/offline.sh'], root);
  git(['mv', '.claude/commands/capture-learnings.md', '.claude/commands/learn.md'], root);
  git(['rm', '-q', 'scripts/old-export.sh'], root);
  write(root, 'CLAUDE.md', CLAUDE_MD);
  git(['add', '-A'], root);
  git(['commit', '-q', '-m', 'rename the checks'], root);

  const home = tempDir('sr-lint-home-');
  const projects = tempDir('sr-lint-projects-');
  const slug = projectSlug(root);
  const later = new Date(Date.now() + 3600e3).toISOString();
  const listing = { type: 'attachment', timestamp: later, attachment: { type: 'skill_listing', content: '- weather: The forecast for a trail\n- other:skill: x\n' } };
  write(projects, `${slug}/a1e0b2c3-1111-4aaa-8aaa-0000000000a1.jsonl`, `${JSON.stringify(listing)}\n`);
  const entry = (session, paths) => ({ v: 1, session, endedAt: new Date().toISOString(), instructions: paths.map((path) => ({ path, chars: 100 })) });
  write(home, `.cache/session-retro/${slug}/ledger.jsonl`, [entry('s1', ['CLAUDE.md']), entry('s2', ['CLAUDE.md']), entry('s3', [])].map((e) => `${JSON.stringify(e)}\n`).join(''));
  const env = { ...process.env, HOME: home, SESSION_RETRO_PROJECTS_DIR: projects };
  for (const k of ['CLAUDE_CONFIG_DIR', 'EVAL_SESSION_RETRO_PROJECTS_DIR']) delete env[k];
  const lint = (args = [], cwd = root) => spawnSync(BIN, ['lint', ...args], { cwd, env, encoding: 'utf8' });
  return { root, lint };
}

describe('session-retro lint', () => {
  const { root, lint } = project();

  test('names each certain broken name, and leaves the unsure ones and the test data out', () => {
    const r = lint();
    expect(r.status, r.stderr).toBe(0);
    const lines = r.stdout.split('\n');
    const broken = lines.slice(lines.indexOf('## Broken names (6)') + 1, lines.indexOf('## Broken names (6)') + 7);
    expect(broken).toEqual([
      expect.stringMatching(/^CLAUDE\.md:3 {2}path {2}scripts\/check-offline\.sh: renamed to tools\/checks\/offline\.sh in [0-9a-f]+ \(\d{4}-\d\d-\d\d\)$/),
      'CLAUDE.md:7  package script  npm run test:trails: no package.json in the project has a script "test:trails" (closest: test:routes, test)',
      'CLAUDE.md:10  import  @docs/trail-format.md: docs/trail-format.md does not exist, so Claude Code loads nothing for it',
      expect.stringMatching(/^CLAUDE\.md:12 {2}slash command {2}\/capture-learnings: renamed to \/learn in /),
      '.claude/settings.json  hook  .claude/hooks/prod-guard.sh: the PreToolUse hook runs it, and it does not exist',
      '.claude/settings.json  hook  .claude/hooks/no-main-edits.sh: the PreToolUse hook runs it, and it is not executable',
    ]);
    expect(r.stdout).not.toContain('old-export');
    expect(r.stdout).not.toContain('nothing-here');
    expect(r.stdout).toContain('2 name(s) not found (--unsure lists them)');
  });

  test('a skill the latest session never listed, and the load with the ledger counts', () => {
    const r = lint();
    expect(r.stdout).toContain('.claude/skills/trail-map/SKILL.md  trail-map');
    expect(r.stdout).not.toMatch(/SKILL\.md {2}weather/);
    expect(r.stdout).toMatch(/every session {4}2 sessions {2}CLAUDE\.md\n/);
    expect(r.stdout).toContain('skill listing: 2 project skill(s) the model may start');
  });

  test('--unsure lists the rest; --json gives every finding with its certainty', () => {
    const u = lint(['--unsure']);
    expect(u.stdout).toContain('CLAUDE.md:13  path  scripts/old-export.sh: deleted in');
    expect(u.stdout).toContain('CLAUDE.md:14  path  out/new-report.md: not found');
    const j = JSON.parse(lint(['--json']).stdout);
    expect(j.git).toBe(true);
    expect(j.broken.filter((f) => f.certain)).toHaveLength(6);
    expect(j.broken.filter((f) => !f.certain).map((f) => f.name)).toEqual(['scripts/old-export.sh', 'out/new-report.md']);
    expect(j.unlisted.map((s) => s.name)).toEqual(['trail-map']);
  });

  test('outside git, nothing shows a rename, so a missing path is unsure; the rest still holds', () => {
    const copy = join(tempDir('sr-lint-nogit-'), 'trailnotes');
    cpSync(root, copy, { recursive: true });
    rmSync(join(copy, '.git'), { recursive: true, force: true });
    const j = JSON.parse(lint(['--json'], copy).stdout);
    expect(j.git).toBe(false);
    expect(j.broken.filter((f) => f.certain).map((f) => f.kind)).toEqual(['package script', 'import', 'hook', 'hook']);
    expect(j.broken.find((f) => f.name === 'scripts/check-offline.sh')).toMatchObject({ certain: false, reason: 'not found' });
  });

  test('a wrong argument is a usage error', () => {
    const r = lint(['--nope']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('unknown argument "--nope"');
  });
});
