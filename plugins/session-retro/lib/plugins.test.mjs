import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { cleanup, tempDir } from '../tests/helpers.mjs';
import { dispatcherNames, executablesIn, installedDispatchers, pluginRoots } from './plugins.mjs';

afterAll(cleanup);

const installed = {
  version: 2,
  plugins: {
    'plotter@plotter': [{ scope: 'user', installPath: '/cache/plotter/abc' }],
    'trail-kit@hub': [{ scope: 'project', installPath: '/cache/trail-kit/1' }, { scope: 'user', installPath: '/cache/trail-kit/2' }],
    'orphan@gone': [],
  },
};
const known = { plotter: { source: { source: 'directory', path: '/repos/plotter' }, installLocation: '/repos/plotter' }, hub: { source: { source: 'github', repo: 'a/b' }, installLocation: '/m/hub' } };

describe('pluginRoots', () => {
  test('a plugin from a directory marketplace runs in place, at the marketplace source; any other from its install path', () => {
    const roots = pluginRoots({
      installed,
      known,
      readMarketplace: (loc) => (loc === '/repos/plotter' ? { plugins: [{ name: 'plotter', source: './plugins/plotter' }] } : null),
    });
    expect(roots).toEqual([
      { name: 'plotter', marketplace: 'plotter', root: '/repos/plotter/plugins/plotter' },
      { name: 'trail-kit', marketplace: 'hub', root: '/cache/trail-kit/2' },
    ]);
  });

  test('falls back to the install path when the marketplace file cannot be read or does not list the plugin', () => {
    expect(pluginRoots({ installed, known, readMarketplace: () => null })[0].root).toBe('/cache/plotter/abc');
    expect(pluginRoots({ installed, known, readMarketplace: () => ({ plugins: [{ name: 'other', source: './x' }] }) })[0].root).toBe('/cache/plotter/abc');
  });

  test('an unknown marketplace and an empty file give the install path and nothing', () => {
    expect(pluginRoots({ installed })[0].root).toBe('/cache/plotter/abc');
    expect(pluginRoots({ installed: {} })).toEqual([]);
    expect(pluginRoots({ installed: null })).toEqual([]);
  });
});

describe('dispatcherNames', () => {
  test('is the sorted distinct names of every root', () => {
    const bins = { '/a': ['plotter', 'helper'], '/b': ['trail-kit', 'helper'] };
    expect(dispatcherNames([{ root: '/a' }, { root: '/b' }, { root: '/none' }], (r) => bins[r] ?? [])).toEqual(['helper', 'plotter', 'trail-kit']);
  });
});

describe('on disk', () => {
  function home() {
    const dir = tempDir('sr-home-');
    const plugin = join(dir, 'repos', 'plotter', 'plugins', 'plotter');
    mkdirSync(join(plugin, 'bin'), { recursive: true });
    writeFileSync(join(plugin, 'bin', 'plotter'), '#!/bin/sh\n');
    chmodSync(join(plugin, 'bin', 'plotter'), 0o755);
    writeFileSync(join(plugin, 'bin', 'notes.txt'), 'not executable');
    mkdirSync(join(dir, 'repos', 'plotter', '.claude-plugin'), { recursive: true });
    writeFileSync(join(dir, 'repos', 'plotter', '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'plotter', source: './plugins/plotter' }] }));
    const plugins = join(dir, '.claude', 'plugins');
    mkdirSync(plugins, { recursive: true });
    writeFileSync(join(plugins, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'plotter@plotter': [{ scope: 'user', installPath: join(dir, 'cache', 'x') }] } }));
    writeFileSync(
      join(plugins, 'known_marketplaces.json'),
      JSON.stringify({ plotter: { source: { source: 'directory', path: join(dir, 'repos', 'plotter') }, installLocation: join(dir, 'repos', 'plotter') } }),
    );
    return { dir, plugin };
  }

  test('executablesIn lists only the executable files of bin/', () => {
    const { plugin } = home();
    expect(executablesIn(plugin)).toEqual(['plotter']);
    expect(executablesIn(join(plugin, 'nowhere'))).toEqual([]);
  });

  test('installedDispatchers adds this plugin\'s own dispatcher, and reads Claude Code plugin files under its configuration folder', () => {
    const { dir } = home();
    expect(installedDispatchers(join(dir, '.claude'))).toEqual(['plotter', 'session-retro']);
  });

  test('is this plugin\'s own alone when the configuration folder holds no plugin files', () => {
    expect(installedDispatchers(tempDir('sr-nohome-'))).toEqual(['session-retro']);
  });
});
