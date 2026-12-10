/**
 * Shared test helpers: throwaway folders and git repositories under the system
 * temp folder, removed after each test file.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const BIN = join(PLUGIN_ROOT, 'bin', 'session-retro');

const made = [];

/** A new empty folder under the system temp folder (its real path). */
export function tempDir(prefix = 'sr-test-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

export function cleanup() {
  while (made.length) rmSync(made.pop(), { recursive: true, force: true });
}

/** git with no user config in the way (no signing, no hooks). */
export function git(args, cwd) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

/** A git repository with one commit. */
export function makeRepo() {
  const dir = tempDir('sr-repo-');
  git(['init', '-q', '-b', 'main'], dir);
  git(['commit', '-q', '--allow-empty', '-m', 'init'], dir);
  return dir;
}

/** Adds a worktree named `name` beside the repository; returns its path. */
export function addWorktree(repo, name) {
  const path = join(tempDir('sr-wt-'), name);
  git(['worktree', 'add', '-q', '-b', `wt-${name}`, path], repo);
  return realpathSync(path);
}
