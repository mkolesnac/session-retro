/**
 * The fixture settings file (tests/fixtures/projects/settings/session-retro.json) sets
 * every key of the schema to a value other than its default, and `setup` run in the
 * fixture's project (tests/fixtures/projects/settings/repo, the notes app for hikers)
 * detects exactly those settings and writes the file as the fixture holds it.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { loadConfig, loadSchema, validateSettings } from '../lib/config.mjs';
import { projectSlug } from '../lib/projectRoot.mjs';
import { BIN, cleanup, git, PLUGIN_ROOT, tempDir } from './helpers.mjs';

afterAll(cleanup);

const FIXTURE_DIR = join(PLUGIN_ROOT, 'tests', 'fixtures', 'projects', 'settings');
const raw = JSON.parse(readFileSync(join(FIXTURE_DIR, 'session-retro.json'), 'utf8'));
const { $schema: _editorHint, ...fixtureSettings } = raw;
const schema = loadSchema();

describe('the fixture settings file', () => {
  test('is valid', () => {
    expect(validateSettings(raw)).toEqual([]);
  });

  test('sets every key of the schema to a value other than its default', () => {
    const keys = Object.keys(schema.properties).filter((k) => k !== '$schema');
    expect(Object.keys(fixtureSettings).sort()).toEqual([...keys].sort());
    for (const key of keys) {
      const def = schema.properties[key].default;
      if (def !== undefined) expect(JSON.stringify(raw[key]), key).not.toBe(JSON.stringify(def));
    }
    expect(raw.scriptDirs).not.toEqual([]);
  });
});

describe('setup in the fixture project', () => {
  let repo;
  let projects;

  beforeAll(() => {
    repo = tempDir('sr-settings-');
    cpSync(join(FIXTURE_DIR, 'repo'), repo, { recursive: true });
    git(['init', '-q', '-b', 'main'], repo);
    git(['add', '.'], repo);
    git(['commit', '-q', '-m', 'trail notes'], repo);
    // The manifests list sessions; setup keeps the ones that have a transcript here.
    projects = tempDir('sr-projects-');
    mkdirSync(join(projects, projectSlug(repo)));
    for (const id of ['aaaaaaaa-1111-4111-8111-000000000001', 'bbbbbbbb-2222-4222-8222-000000000002', 'cccccccc-3333-4333-8333-000000000003']) {
      writeFileSync(join(projects, projectSlug(repo), `${id}.jsonl`), '');
    }
  });

  const setup = (...args) => spawnSync(BIN, ['setup', ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, SESSION_RETRO_PROJECTS_DIR: projects } });

  test('--print --json detects every key as the fixture sets it, and is sure of all of it', () => {
    const r = setup('--print', '--json');
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.settings).toEqual(fixtureSettings);
    expect(out.unsure).toEqual([]);
    expect(out.settingsFile).toBe(join(repo, 'session-retro.json'));
  });

  test('without a flag it writes the file the fixture holds, and the settings loader reads it back', () => {
    const r = setup();
    expect(r.status).toBe(0);
    const written = JSON.parse(readFileSync(join(repo, 'session-retro.json'), 'utf8'));
    expect(written).toEqual(fixtureSettings);
    expect(Object.keys(written)).toEqual([...Object.keys(written)].sort());
    const config = loadConfig({ cwd: repo, env: { SESSION_RETRO_PROJECTS_DIR: projects } });
    expect(config).toMatchObject({ settingsFound: true, scriptDirs: ['dev', 'tools'], runManifests: fixtureSettings.runManifests, instructions: 'docs/retro.md' });
    expect(config.isDefault).toEqual({ scriptDirs: false, runManifests: false, instructions: false });
  });
});
