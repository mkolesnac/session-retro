import { mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { addWorktree, cleanup, makeRepo, tempDir } from '../tests/helpers.mjs';
import { claudeConfigDir, isTranscriptDirOf, mainTree, projectContext, projectRoot, projectsDir, projectSlug, transcriptDirs, userStateDir } from './projectRoot.mjs';

afterAll(cleanup);

describe('project root and main tree', () => {
  test('the project root is the top level from any folder inside the repository', () => {
    const repo = makeRepo();
    const deep = join(repo, 'a', 'b');
    mkdirSync(deep, { recursive: true });
    expect(projectRoot(deep)).toBe(repo);
    expect(mainTree(deep)).toBe(repo);
  });

  test('in a worktree the project root is the worktree and the main tree is the main checkout', () => {
    const repo = makeRepo();
    const wt = addWorktree(repo, 'feature-x');
    expect(projectRoot(wt)).toBe(wt);
    expect(mainTree(wt)).toBe(repo);
    const ctx = projectContext(wt, { SESSION_RETRO_PROJECTS_DIR: tempDir() });
    expect(ctx).toMatchObject({
      projectRoot: wt,
      mainTree: repo,
      settingsPath: join(repo, 'session-retro.json'),
      stateDir: join(repo, '.session-retro'),
      projectSlug: projectSlug(repo),
      transcriptDirs: [],
    });
  });

  test('outside a git repository the working directory is the project root and the main tree', () => {
    const dir = tempDir();
    expect(projectRoot(dir)).toBe(dir);
    expect(mainTree(dir)).toBe(dir);
  });
});

describe('the project slug and the transcript folders', () => {
  test('the slug is the main tree path with every non-alphanumeric character replaced by a dash', () => {
    expect(projectSlug('/Users/ann/repos/notes-app')).toBe('-Users-ann-repos-notes-app');
    expect(projectSlug('/x/My Site (v2)/.dot')).toBe('-x-My-Site--v2---dot');
  });

  test('a folder belongs to the project when it is the slug or the slug and a double dash (a worktree session)', () => {
    const slug = '-Users-ann-repos-notes';
    expect(isTranscriptDirOf(slug, slug)).toBe(true);
    expect(isTranscriptDirOf(`${slug}--claude-worktrees-fix-sync`, slug)).toBe(true);
    expect(isTranscriptDirOf(`${slug}-extra`, slug)).toBe(false);
    expect(isTranscriptDirOf('-Users-ann-repos-other', slug)).toBe(false);
  });

  test('transcriptDirs lists the matching folders under the projects dir, and none for a missing one', () => {
    const root = tempDir('sr-projects-');
    const slug = '-Users-ann-repos-notes';
    for (const name of [slug, `${slug}--claude-worktrees-a`, `${slug}--claude-worktrees-b`, `${slug}-extra`, '-Users-ann-repos-other']) mkdirSync(join(root, name));
    expect(transcriptDirs(slug, root)).toEqual([join(root, slug), join(root, `${slug}--claude-worktrees-a`), join(root, `${slug}--claude-worktrees-b`)]);
    expect(transcriptDirs(slug, join(root, 'missing'))).toEqual([]);
  });

  test('the projects dir is SESSION_RETRO_PROJECTS_DIR, else its EVAL_ copy, else ~/.claude/projects; a relative one is taken from the working directory', () => {
    expect(projectsDir({ SESSION_RETRO_PROJECTS_DIR: '/a', EVAL_SESSION_RETRO_PROJECTS_DIR: '/b' }, '/w')).toBe('/a');
    expect(projectsDir({ EVAL_SESSION_RETRO_PROJECTS_DIR: '/b' }, '/w')).toBe('/b');
    expect(projectsDir({ EVAL_SESSION_RETRO_PROJECTS_DIR: '.transcripts' }, '/w')).toBe('/w/.transcripts');
    expect(projectsDir({}, '/w')).toBe(join(homedir(), '.claude', 'projects'));
  });

  test('Claude Code\u2019s configuration folder is CLAUDE_CONFIG_DIR, else ~/.claude, and holds the default projects dir', () => {
    expect(claudeConfigDir({}, '/h')).toBe('/h/.claude');
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: '/c' }, '/h')).toBe('/c');
    expect(projectsDir({ CLAUDE_CONFIG_DIR: '/c' }, '/w')).toBe('/c/projects');
    expect(projectsDir({ CLAUDE_CONFIG_DIR: '/c', EVAL_SESSION_RETRO_PROJECTS_DIR: '/b' }, '/w')).toBe('/b');
  });

  test('projectContext reads the transcript folders from a relative EVAL_ projects dir under the working directory', () => {
    const dir = tempDir();
    const slug = projectSlug(dir);
    mkdirSync(join(dir, '.transcripts', slug), { recursive: true });
    expect(projectContext(dir, { EVAL_SESSION_RETRO_PROJECTS_DIR: '.transcripts' }).transcriptDirs).toEqual([join(dir, '.transcripts', slug)]);
  });

  test('the user state folder is under ~/.cache/session-retro/<slug> for the default configuration folder', () => {
    expect(userStateDir('-x-y', {}, '/home/ann')).toBe('/home/ann/.cache/session-retro/-x-y');
    expect(userStateDir('-x-y', { CLAUDE_CONFIG_DIR: '' }, '/home/ann')).toBe('/home/ann/.cache/session-retro/-x-y');
    expect(userStateDir('-x-y', { CLAUDE_CONFIG_DIR: '/home/ann/.claude/' }, '/home/ann')).toBe('/home/ann/.cache/session-retro/-x-y');
  });

  test('another configuration folder keeps its own user state, under configs/<config slug>/<slug>', () => {
    expect(userStateDir('-x-y', { CLAUDE_CONFIG_DIR: '/home/ann/.claude-work' }, '/home/ann')).toBe('/home/ann/.cache/session-retro/configs/-home-ann--claude-work/-x-y');
    expect(userStateDir('-x-y', { CLAUDE_CONFIG_DIR: '/c' }, '/home/ann')).not.toBe(userStateDir('-x-y', { CLAUDE_CONFIG_DIR: '/d' }, '/home/ann'));
  });

  test('the default configuration folder reached through a symlink is still the default', () => {
    const home = tempDir();
    mkdirSync(join(home, '.claude'));
    symlinkSync(join(home, '.claude'), join(home, 'claude-link'));
    expect(userStateDir('-x-y', { CLAUDE_CONFIG_DIR: join(home, 'claude-link') }, home)).toBe(join(home, '.cache', 'session-retro', '-x-y'));
  });

  test('projectContext keys the user state folder by the CLAUDE_CONFIG_DIR it is given', () => {
    const dir = tempDir();
    const ctx = projectContext(dir, { CLAUDE_CONFIG_DIR: '/elsewhere/claude' });
    expect(ctx.userStateDir).toContain(join('.cache', 'session-retro', 'configs', '-elsewhere-claude', projectSlug(ctx.mainTree)));
  });
});
