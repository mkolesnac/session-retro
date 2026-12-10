import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, test } from 'vitest';

import { addWorktree, BIN, cleanup, git, makeRepo, tempDir } from '../tests/helpers.mjs';
import { configAsJson, defaultScriptDirs, describeConfig, effectiveSettings, loadConfig, loadSchema, trackedDirsOf, validateSettings } from './config.mjs';
import { RetroError } from './errors.mjs';
import { unsupportedKeywords } from './schemaCheck.mjs';

afterAll(cleanup);

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures', 'projects', 'settings', 'session-retro.json');

/** A repository with tracked folders and files. */
function project(files = ['scripts/a.mjs', 'tools/b.sh', 'app/notes/list.ts', 'README.md']) {
  const repo = makeRepo();
  for (const f of files) {
    mkdirSync(join(repo, f, '..'), { recursive: true });
    writeFileSync(join(repo, f), 'x\n');
  }
  git(['add', '.'], repo);
  git(['commit', '-q', '-m', 'files'], repo);
  return repo;
}

describe('trackedDirsOf and defaultScriptDirs', () => {
  test('every folder above a tracked file, once', () => {
    expect(trackedDirsOf(['a/b/c.txt', 'a/d.txt', 'e.txt'])).toEqual(new Set(['a', 'a/b']));
  });

  test('the default script folders are those of scripts, tools and bin that are tracked, in that order', () => {
    expect(defaultScriptDirs(new Set(['tools', 'scripts', 'src']))).toEqual(['scripts', 'tools']);
    expect(defaultScriptDirs(new Set(['bin']))).toEqual(['bin']);
    expect(defaultScriptDirs(new Set())).toEqual([]);
  });
});

describe('the schema', () => {
  test('uses only keywords the settings checker understands, and describes every key', () => {
    const schema = loadSchema();
    expect(unsupportedKeywords(schema)).toEqual([]);
    for (const [key, def] of Object.entries(schema.properties)) expect(def, key).toHaveProperty(key === '$schema' ? 'type' : 'description');
  });
});

describe('validateSettings', () => {
  test('accepts a version-1 file with any of the three keys', () => {
    expect(validateSettings({ version: 1 })).toEqual([]);
    expect(validateSettings({ version: 1, scriptDirs: ['scripts'], runManifests: ['r/*/run.json'], instructions: 'docs/retro.md' })).toEqual([]);
  });

  test('names the key at fault', () => {
    expect(validateSettings({ version: 1, scriptDirs: 'scripts' }).map((e) => e.path)).toEqual(['scriptDirs']);
    expect(validateSettings({ version: 1, runManifests: ['ok', 3] }).map((e) => e.path)).toEqual(['runManifests[1]']);
    expect(validateSettings({ version: 1, instructions: '' }).map((e) => e.path)).toEqual(['instructions']);
    expect(validateSettings({ version: 1, colour: 'red' })[0]).toMatchObject({ path: 'colour', message: expect.stringContaining('unknown key') });
  });

  test('a missing or other version is refused', () => {
    expect(validateSettings({})[0]).toMatchObject({ path: 'version', message: expect.stringContaining('no "version"') });
    expect(validateSettings({ version: 2 })[0].message).toContain('version 2');
    expect(validateSettings([])[0].path).toBe('version');
  });

  test('a path outside the project is refused', () => {
    expect(validateSettings({ version: 1, scriptDirs: ['/abs'] })[0]).toMatchObject({ path: 'scriptDirs[0]' });
    expect(validateSettings({ version: 1, instructions: '../x.md' })[0]).toMatchObject({ path: 'instructions' });
    expect(validateSettings({ version: 1, runManifests: ['../*/run.json'] })[0]).toMatchObject({ path: 'runManifests[0]' });
  });
});

describe('effectiveSettings', () => {
  test('no file means the defaults, all marked', () => {
    expect(effectiveSettings(null, new Set(['scripts']))).toEqual({
      scriptDirs: ['scripts'],
      runManifests: [],
      instructions: '.claude/session-retro.md',
      isDefault: { scriptDirs: true, runManifests: true, instructions: true },
    });
  });

  test('a key in the file replaces its default and is not marked; a trailing slash is dropped', () => {
    expect(effectiveSettings({ version: 1, scriptDirs: ['dev/'], instructions: 'docs/retro.md' }, new Set(['scripts']))).toEqual({
      scriptDirs: ['dev'],
      runManifests: [],
      instructions: 'docs/retro.md',
      isDefault: { scriptDirs: false, runManifests: true, instructions: false },
    });
  });
});

describe('the fixture settings file', () => {
  const raw = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  const schema = loadSchema();

  test('is valid', () => {
    expect(validateSettings(raw)).toEqual([]);
  });

  test('sets every key of the schema to a value other than its default', () => {
    const keys = Object.keys(schema.properties).filter((k) => k !== '$schema');
    for (const key of keys) {
      expect(raw, key).toHaveProperty(key);
      const def = schema.properties[key].default;
      if (def !== undefined) expect(JSON.stringify(raw[key]), key).not.toBe(JSON.stringify(def));
    }
    expect(raw.scriptDirs).not.toEqual([]);
  });
});

describe('loadConfig', () => {
  test('a project without a settings file gets the defaults, from its tracked folders', () => {
    const repo = project();
    const c = loadConfig({ cwd: repo, env: { SESSION_RETRO_PROJECTS_DIR: tempDir() } });
    expect(c.settingsFound).toBe(false);
    expect(c.scriptDirs).toEqual(['scripts', 'tools']);
    expect(c.runManifests).toEqual([]);
    expect(c.instructions).toBe('.claude/session-retro.md');
    expect(c.settingsPath).toBe(join(repo, 'session-retro.json'));
    expect(c.trackedFiles).toContain('scripts/a.mjs');
    expect(c.trackedDirs.has('app/notes')).toBe(true);
  });

  test('reads session-retro.json at the main tree, also from a worktree of it', () => {
    const repo = project();
    writeFileSync(join(repo, 'session-retro.json'), JSON.stringify({ version: 1, scriptDirs: ['tools'], runManifests: ['runs/*/run.json'] }));
    const c = loadConfig({ cwd: repo, env: {} });
    expect(c).toMatchObject({ settingsFound: true, scriptDirs: ['tools'], runManifests: ['runs/*/run.json'] });
    expect(c.isDefault).toEqual({ scriptDirs: false, runManifests: false, instructions: true });
    const wt = addWorktree(repo, 'feature-x');
    expect(loadConfig({ cwd: wt, env: {} })).toMatchObject({ settingsFound: true, mainTree: repo, projectRoot: wt, scriptDirs: ['tools'] });
  });

  test('--settings reads another file, resolved against the working directory', () => {
    const repo = project();
    const other = join(tempDir(), 'other.json');
    writeFileSync(other, JSON.stringify({ version: 1, scriptDirs: ['app'] }));
    expect(loadConfig({ cwd: repo, env: {}, settingsFile: other }).scriptDirs).toEqual(['app']);
    expect(() => loadConfig({ cwd: repo, env: {}, settingsFile: join(repo, 'nope.json') })).toThrow(/does not exist/);
  });

  test('an invalid file is a RetroError naming the file and the key', () => {
    const repo = project();
    writeFileSync(join(repo, 'session-retro.json'), JSON.stringify({ version: 1, scriptDirs: 'scripts' }));
    let err;
    try {
      loadConfig({ cwd: repo, env: {} });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(RetroError);
    expect(err.message).toContain(join(repo, 'session-retro.json'));
    expect(err.details[0]).toMatch(/^scriptDirs: expected array/);
    writeFileSync(join(repo, 'session-retro.json'), '{ not json');
    expect(() => loadConfig({ cwd: repo, env: {} })).toThrow(/not valid JSON/);
  });
});

describe('config show', () => {
  test('describeConfig makes every path absolute and marks the defaults', () => {
    const repo = project();
    writeFileSync(join(repo, 'session-retro.json'), JSON.stringify({ version: 1, runManifests: ['runs/*/run.json'] }));
    const lines = describeConfig(loadConfig({ cwd: repo, env: { SESSION_RETRO_PROJECTS_DIR: tempDir() } }));
    const text = lines.join('\n');
    expect(text).toContain(`scriptDirs      ${join(repo, 'scripts')}, ${join(repo, 'tools')}  [default`);
    expect(text).toContain(`runManifests    ${join(repo, 'runs/*/run.json')}\n`);
    expect(text).toContain(`instructions    ${join(repo, '.claude/session-retro.md')}  (absent)  [default]`);
    expect(text).toContain('(read)');
  });

  test('configAsJson carries the absolute paths and the default marks', () => {
    const repo = project();
    const json = configAsJson(loadConfig({ cwd: repo, env: {} }));
    expect(json.settings).toEqual({ scriptDirs: [join(repo, 'scripts'), join(repo, 'tools')], runManifests: [], instructions: join(repo, '.claude/session-retro.md') });
    expect(json.isDefault).toEqual({ scriptDirs: true, runManifests: true, instructions: true });
  });

  test('the dispatcher prints it, as text and as JSON; an invalid file exits 1 naming the key', () => {
    const repo = project();
    const run = (...args) => spawnSync(BIN, ['config', 'show', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, SESSION_RETRO_PROJECTS_DIR: tempDir() } });
    const text = run();
    expect(text.status).toBe(0);
    expect(text.stdout).toContain(`main tree       ${repo}`);
    expect(JSON.parse(run('--json').stdout).settings.scriptDirs).toEqual([join(repo, 'scripts'), join(repo, 'tools')]);
    writeFileSync(join(repo, 'session-retro.json'), JSON.stringify({ version: 1, instructions: 7 }));
    const bad = run();
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('instructions: expected string');
    expect(spawnSync(BIN, ['config', 'show', '--bogus'], { cwd: repo, encoding: 'utf8' }).status).toBe(2);
    expect(spawnSync(BIN, ['config', 'hide'], { cwd: repo, encoding: 'utf8' }).status).toBe(2);
  });
});
