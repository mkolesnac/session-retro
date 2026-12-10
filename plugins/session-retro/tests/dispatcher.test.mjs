import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, test } from 'vitest';

import { BUILTINS, main, route, toolCommand, toolHeader } from '../lib/cli.mjs';
import { TOOLS } from '../lib/tools.mjs';
import { BIN, cleanup, PLUGIN_ROOT, tempDir } from './helpers.mjs';

afterAll(cleanup);

/** Runs main() with captured output. */
async function run(argv, io = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { pluginRoot: PLUGIN_ROOT, out: (s) => out.push(s), err: (s) => err.push(s), stdio: 'ignore', ...io });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function runBin(args, { cwd = PLUGIN_ROOT, bin = BIN } = {}) {
  const r = spawnSync(bin, args, { cwd, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A plugin root with docs and three fake tools (node, sh, exec) that record how they were called. */
function fakePlugin() {
  const root = tempDir('sr-plugin-');
  mkdirSync(join(root, 'docs', 'deep'), { recursive: true });
  writeFileSync(join(root, 'docs', 'settings.md'), '# settings\n');
  writeFileSync(join(root, 'docs', 'deep', 'note.md'), '# note\n');
  mkdirSync(join(root, 'tools'));
  const record = (via) =>
    `require('node:fs').writeFileSync(process.argv[2], JSON.stringify({ via: '${via}', args: process.argv.slice(3), cwd: process.cwd(), root: process.env.SESSION_RETRO_PLUGIN_ROOT }));\n` +
    'process.exit(Number(process.env.FAKE_EXIT || 0));\n';
  writeFileSync(join(root, 'tools', 'rec.cjs'), record('node'));
  writeFileSync(join(root, 'tools', 'rec-sh.cjs'), record('sh'));
  writeFileSync(join(root, 'tools', 'rec.sh'), `exec "${process.execPath}" "$(dirname "$0")/rec-sh.cjs" "$@"\n`);
  writeFileSync(join(root, 'tools', 'rec-exec'), `#!${process.execPath}\n${record('exec')}`);
  chmodSync(join(root, 'tools', 'rec-exec'), 0o755);
  const tools = [
    { name: 'rec-node', run: 'node', path: 'tools/rec.cjs', summary: 'node tool' },
    { name: 'rec-sh', run: 'sh', path: 'tools/rec.sh', summary: 'shell tool' },
    { name: 'rec-exec', run: 'exec', path: 'tools/rec-exec', summary: 'executable tool' },
    { name: 'absent', run: 'node', path: 'tools/absent.mjs', summary: 'not shipped' },
  ];
  return { root, tools };
}

describe('route', () => {
  const tools = [{ name: 'profile', run: 'node', path: 'tools/profile/profile.mjs', summary: 'x' }];

  test('no arguments is help with exit 2; help, --help and -h are help with exit 0', () => {
    expect(route([], tools)).toEqual({ kind: 'help', exitCode: 2 });
    for (const h of ['help', '--help', '-h']) expect(route([h], tools)).toEqual({ kind: 'help', exitCode: 0 });
  });

  test('built-ins route with their arguments', () => {
    expect(route(['docs', 'path', 'settings'], tools)).toEqual({ kind: 'builtin', command: 'docs', args: ['path', 'settings'] });
  });

  test('a tool row routes with every argument after its name, untouched', () => {
    expect(route(['profile', '--top', '5', '--', '-x'], tools)).toEqual({ kind: 'tool', tool: tools[0], args: ['--top', '5', '--', '-x'] });
  });

  test('a built-in name cannot be taken by a tool row', () => {
    expect(route(['docs', 'path', 'x'], [{ name: 'docs', run: 'node', path: 'x', summary: 'x' }]).kind).toBe('builtin');
  });

  test('anything else is unknown', () => {
    expect(route(['profil'], tools)).toEqual({ kind: 'unknown', name: 'profil' });
  });

  test('a tool with --help or -h alone is its help; with other arguments, it runs', () => {
    for (const h of ['--help', '-h']) expect(route(['profile', h], tools)).toEqual({ kind: 'toolHelp', tool: tools[0] });
    expect(route(['profile', '--top', '3', '--help'], tools).kind).toBe('tool');
  });
});

describe("a tool's help", () => {
  test('toolHeader reads a /** */ block, // lines or # lines after the shebang', () => {
    expect(toolHeader('#!/usr/bin/env node\n/**\n * profile — cost.\n *\n *   session-retro profile [--top n]\n */\nimport x;')).toBe('profile — cost.\n\n  session-retro profile [--top n]');
    expect(toolHeader('#!/usr/bin/env node\n// profile — cost.\n//   session-retro profile\n\nimport x;')).toBe('profile — cost.\n  session-retro profile');
    expect(toolHeader('#!/bin/sh\n# walk — drive.\n#\n# Usage: x\nset -e\n')).toBe('walk — drive.\n\nUsage: x');
  });

  test('every shipped tool prints a header naming it, exit 0', async () => {
    for (const t of TOOLS) {
      const r = await run([t.name, '--help']);
      expect(r.code, t.name).toBe(0);
      expect(r.out, t.name).toContain(t.name);
    }
  });
});

describe('the tool table', () => {
  test('rows are well formed, uniquely named and never a built-in name', () => {
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of TOOLS) {
      expect(t.name).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(BUILTINS).not.toContain(t.name);
      expect(['node', 'sh', 'exec']).toContain(t.run);
      expect(t.path).not.toMatch(/^\//);
      expect(typeof t.summary).toBe('string');
    }
  });

  test('toolCommand builds the command line of each run kind', () => {
    const { root, tools } = fakePlugin();
    expect(toolCommand(tools[0], ['a'], root)).toEqual({ cmd: process.execPath, args: [join(root, 'tools/rec.cjs'), 'a'] });
    expect(toolCommand(tools[1], ['a'], root)).toEqual({ cmd: 'sh', args: [join(root, 'tools/rec.sh'), 'a'] });
    expect(toolCommand(tools[2], ['a'], root)).toEqual({ cmd: join(root, 'tools/rec-exec'), args: ['a'] });
  });
});

describe('main', () => {
  test('each run kind gets the arguments, the caller cwd and the plugin root; the exit code passes through', async () => {
    const { root, tools } = fakePlugin();
    const cwd = tempDir('sr-cwd-');
    for (const name of ['rec-node', 'rec-sh', 'rec-exec']) {
      const outFile = join(cwd, `${name}.json`);
      const r = await run([name, outFile, 'a b', '--flag'], { pluginRoot: root, tools, cwd });
      expect(r.code).toBe(0);
      const got = JSON.parse(readFileSync(outFile, 'utf8'));
      expect(got).toMatchObject({ via: name.slice(4), args: ['a b', '--flag'], cwd, root });
    }
    const failing = await run(['rec-node', join(cwd, 'x.json')], { pluginRoot: root, tools, cwd, env: { ...process.env, FAKE_EXIT: '3' } });
    expect(failing.code).toBe(3);
  });

  test('a tool not in this copy of the plugin exits 127 with its message', async () => {
    const { root, tools } = fakePlugin();
    const r = await run(['absent'], { pluginRoot: root, tools });
    expect(r.code).toBe(127);
    expect(r.err).toBe('session-retro: absent: tools/absent.mjs is not in this copy of the plugin');
  });

  test('an unknown command exits 1 and prints the help text', async () => {
    const r = await run(['bogus']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/unknown command "bogus"/);
    expect(r.err).toContain('usage: session-retro');
    expect(r.err).toContain(`plugin root: ${PLUGIN_ROOT}`);
  });

  test('help lists the built-ins, every tool row and, as its last line, the plugin root', async () => {
    const { root, tools } = fakePlugin();
    const r = await run(['help'], { pluginRoot: root, tools });
    expect(r.code).toBe(0);
    for (const t of tools) expect(r.out).toContain(t.name);
    expect(r.out).toContain('docs path <name>');
    expect(r.out).toContain('setup [--print] [--json]');
    expect(r.out.split('\n').at(-1)).toBe(`plugin root: ${root}`);
  });

  test('docs path', async () => {
    const { root } = fakePlugin();
    expect((await run(['docs', 'list'], { pluginRoot: root })).code).toBe(2);
    expect((await run(['docs', 'path', 'settings'], { pluginRoot: root })).out).toBe(join(root, 'docs/settings.md'));
    expect((await run(['docs', 'path', 'deep/note.md'], { pluginRoot: root })).out).toBe(join(root, 'docs/deep/note.md'));
    const missing = await run(['docs', 'path', 'nope'], { pluginRoot: root });
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/no doc "nope" .*known: deep\/note, settings/);
    expect((await run(['docs', 'path', '../package'], { pluginRoot: root })).code).toBe(2);
    expect((await run(['docs', 'path'], { pluginRoot: root })).code).toBe(2);
    expect((await run(['docs', 'open'], { pluginRoot: root })).code).toBe(2);
  });
});

describe('bin/session-retro', () => {
  test('is executable and finds the plugin root from its own location, through a symlink too', () => {
    const direct = runBin(['help']);
    expect(direct.code).toBe(0);
    expect(direct.out.trimEnd().split('\n').at(-1)).toBe(`plugin root: ${PLUGIN_ROOT}`);
    const linkDir = tempDir('sr-bin-');
    const link = join(linkDir, 'session-retro');
    symlinkSync(BIN, link);
    const viaLink = runBin(['help'], { bin: link, cwd: linkDir });
    expect(viaLink.code).toBe(0);
    expect(viaLink.out.trimEnd().split('\n').at(-1)).toBe(`plugin root: ${PLUGIN_ROOT}`);
  });

  test('docs path of an unknown doc exits 1; an unknown command exits 1 with the help text', () => {
    const doc = runBin(['docs', 'path', 'no-such-doc']);
    expect(doc.code).toBe(1);
    expect(doc.err).toMatch(/no doc "no-such-doc"/);
    const unknown = runBin(['frobnicate']);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('usage: session-retro');
  });

  test('does not read CLAUDE_PLUGIN_ROOT', () => {
    expect(readFileSync(BIN, 'utf8')).not.toMatch(/process\.env\.CLAUDE_PLUGIN_ROOT/);
  });
});
