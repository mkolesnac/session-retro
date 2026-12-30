/**
 * The project a session-retro command runs in, found from the working directory:
 *
 * - the project root is `git rev-parse --show-toplevel` (a worktree's own root
 *   inside a worktree), falling back to the working directory outside git;
 * - the main tree is the parent of `git rev-parse --path-format=absolute
 *   --git-common-dir`, so a worktree finds the main tree's files;
 * - the project slug is the main tree's absolute path with every
 *   non-alphanumeric character replaced by `-`: the name Claude Code gives the
 *   project's transcript folder under ~/.claude/projects/ (under $CLAUDE_CONFIG_DIR/projects/
 *   when Claude Code's configuration folder is moved);
 * - the transcript folders are every folder there named by the slug or by the
 *   slug and `--` (a worktree session's folder is `<slug>--claude-worktrees-<name>`).
 *   A folder that merely starts with the slug (`<slug>-other`) is another project;
 *   a worktree elsewhere (`git worktree add ../app-feature`) has a folder named by its own
 *   path, so the folders of every worktree `git worktree list` names, and of every one
 *   the session watcher saw a session in (`worktrees.json` in the user state folder, which keeps
 *   a removed worktree's), are read too, and so is `imported/` in the user state folder, the
 *   threads of a claude.ai project that `session-retro import` made into transcripts;
 * - project state lives under <main tree>/.session-retro/ (none today), user state
 *   under ~/.cache/session-retro/<slug>/; when CLAUDE_CONFIG_DIR names a configuration
 *   folder other than ~/.claude (a second Claude account, say), its sessions are other
 *   sessions, and their user state is under
 *   ~/.cache/session-retro/configs/<config slug>/<slug>/, the config slug made from the
 *   folder's path by the same rule as the project slug.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const SETTINGS_FILE = 'session-retro.json';
export const STATE_DIR = '.session-retro';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function real(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The project root of `cwd`: the git top level, or `cwd` itself outside git. */
export function projectRoot(cwd = process.cwd()) {
  try {
    return real(git(['rev-parse', '--show-toplevel'], cwd));
  } catch {
    return real(cwd);
  }
}

/** The main tree of `cwd` (the same as the project root outside a worktree and outside git). */
export function mainTree(cwd = process.cwd()) {
  try {
    return real(dirname(git(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd)));
  } catch {
    return real(cwd);
  }
}

/** The project slug of a main tree path. */
export function projectSlug(main) {
  return main.replace(/[^A-Za-z0-9]/g, '-');
}

/** Claude Code's configuration folder: CLAUDE_CONFIG_DIR, else ~/.claude. */
export function claudeConfigDir(env = process.env, home = homedir()) {
  return env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : join(home, '.claude');
}

/**
 * The transcripts root: SESSION_RETRO_PROJECTS_DIR, else EVAL_SESSION_RETRO_PROJECTS_DIR
 * (an eval case of `claude plugin eval` may only pass variables named EVAL_*), else
 * `projects/` in Claude Code's configuration folder. A relative path is taken from the
 * working directory.
 */
export function projectsDir(env = process.env, cwd = process.cwd()) {
  const set = env.SESSION_RETRO_PROJECTS_DIR || env.EVAL_SESSION_RETRO_PROJECTS_DIR;
  return set ? resolve(cwd, set) : join(claudeConfigDir(env), 'projects');
}

/** Whether a transcript folder name belongs to the project with this slug. */
export function isTranscriptDirOf(name, slug) {
  return name === slug || name.startsWith(`${slug}--`);
}

/**
 * The absolute paths of the project's transcript folders, sorted: those of the slug, and of
 * `others`, the slugs of worktrees outside the main tree.
 */
export function transcriptDirs(slug, root = projectsDir(), others = []) {
  let names;
  try {
    names = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  const slugs = [slug, ...others];
  return names.filter((n) => slugs.some((s) => isTranscriptDirOf(n, s))).sort().map((n) => join(root, n));
}

const WORKTREES_FILE = 'worktrees.json';

/** The worktrees the session watcher saw a session in (`rememberWorktree`). */
export function knownWorktrees(stateDir) {
  try {
    const list = JSON.parse(readFileSync(join(stateDir, WORKTREES_FILE), 'utf8'));
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Keeps the worktree `ctx` runs in, when it is not the main tree, so that its sessions'
 * transcripts are still found once it is removed (`git worktree list` no longer names it then).
 */
export function rememberWorktree(ctx) {
  const root = ctx.projectRoot;
  if (root === ctx.mainTree) return;
  const known = knownWorktrees(ctx.userStateDir);
  if (known.includes(root)) return;
  mkdirSync(ctx.userStateDir, { recursive: true });
  writeFileSync(join(ctx.userStateDir, WORKTREES_FILE), `${JSON.stringify([...known, root], null, 1)}\n`);
}

/**
 * The slugs of the worktrees other than `main` (`paths`, as git prints them, and their real
 * paths). One under `.claude/worktrees/` already has the main tree's slug and `--`; one
 * anywhere else, even under the main tree, has a folder of its own.
 */
export function outsideWorktreeSlugs(main, paths) {
  const slugs = new Set();
  for (const p of paths) {
    for (const path of new Set([p, real(p)])) {
      if (path === main) continue;
      slugs.add(projectSlug(path));
    }
  }
  return [...slugs];
}

/**
 * The user-state folder of a project, for the configuration folder `env` names:
 * ~/.cache/session-retro/<slug>/ for the default configuration folder ~/.claude, else
 * ~/.cache/session-retro/configs/<config slug>/<slug>/. A project slug starts with `-`
 * (an absolute path), so it is never `configs`.
 */
export function userStateDir(slug, env = process.env, home = homedir()) {
  const base = join(home, '.cache', 'session-retro');
  const config = real(claudeConfigDir(env, home));
  if (config === real(join(home, '.claude'))) return join(base, slug);
  return join(base, 'configs', projectSlug(config), slug);
}

/** Where `session-retro import` writes the transcripts it makes, under the user state folder. */
export const importedDir = (stateDir) => join(stateDir, 'imported');

/** The absolute path of every worktree of the repository at `cwd`; empty outside git. */
export function worktreePaths(cwd = process.cwd()) {
  try {
    return git(['worktree', 'list', '--porcelain'], cwd)
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice('worktree '.length));
  } catch {
    return [];
  }
}

/** The roots a path in a transcript may be under: the main tree, the project root and every worktree. */
export function projectRoots(ctx) {
  return [...new Set([ctx.mainTree, ctx.projectRoot, ...worktreePaths(ctx.projectRoot)])];
}

/** Everything a command needs to know about where it runs. */
export function projectContext(cwd = process.cwd(), env = process.env) {
  const root = projectRoot(cwd);
  const main = mainTree(cwd);
  const slug = projectSlug(main);
  const state = userStateDir(slug, env, env.HOME || homedir());
  const imported = importedDir(state);
  const others = outsideWorktreeSlugs(main, [...worktreePaths(root), ...knownWorktrees(state)]);
  return {
    projectRoot: root,
    mainTree: main,
    projectSlug: slug,
    settingsPath: join(main, SETTINGS_FILE),
    stateDir: join(main, STATE_DIR),
    userStateDir: state,
    transcriptDirs: [...transcriptDirs(slug, projectsDir(env, cwd), others), ...(existsSync(imported) ? [imported] : [])],
  };
}
