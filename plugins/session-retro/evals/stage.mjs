#!/usr/bin/env node
/**
 * Writes the copy of this plugin that an eval run tests: the plugin as it is here, with the hooks
 * of evals/file-watch added to its own. The watcher is for the evals alone, so it is not in the
 * plugin's hooks/hooks.json, which every install runs; and an eval run loads one plugin and may
 * read no other folder, so it cannot be a second plugin beside this one.
 *
 *   node evals/stage.mjs <folder>     replaces <folder> (evals/run.sh gives evals/results/plugin)
 *
 * The watcher goes to <folder>/file-watch/, outside evals/, which a run may not read. Left out:
 * node_modules/ and evals/results/.
 */
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Two hooks files as one: every event with the groups of both, the first's first. */
export function mergeHooks(a, b) {
  const events = new Set([...Object.keys(a.hooks), ...Object.keys(b.hooks)]);
  return { ...a, hooks: Object.fromEntries([...events].map((e) => [e, [...(a.hooks[e] ?? []), ...(b.hooks[e] ?? [])]])) };
}

/** Writes the staged copy to `target`, replacing the one there; refuses a folder that is anything else. */
export function stage(target) {
  const manifest = join('.claude-plugin', 'plugin.json');
  if (existsSync(target) && !(existsSync(join(target, manifest)) && existsSync(join(target, 'file-watch', 'watch.mjs')))) {
    throw new Error(`${target} exists and is not a staged copy of the plugin: remove it, or give another folder`);
  }
  rmSync(target, { recursive: true, force: true });
  // Entry by entry: Node refuses to copy a folder into one of its own subfolders.
  const copyIn = (dir, leftOut) => {
    for (const name of readdirSync(join(PLUGIN, dir))) {
      if (!leftOut.includes(name)) cpSync(join(PLUGIN, dir, name), join(target, dir, name), { recursive: true });
    }
  };
  copyIn('', ['node_modules', 'evals']);
  copyIn('evals', ['results']);
  const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
  const merged = mergeHooks(read(join(PLUGIN, 'hooks', 'hooks.json')), read(join(PLUGIN, 'evals', 'file-watch', 'hooks.json')));
  writeFileSync(join(target, 'hooks', 'hooks.json'), `${JSON.stringify(merged, null, 2)}\n`);
  cpSync(join(PLUGIN, 'evals', 'file-watch', 'watch.mjs'), join(target, 'file-watch', 'watch.mjs'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) {
    console.error('usage: node evals/stage.mjs <folder>');
    process.exit(1);
  }
  stage(resolve(process.argv[2]));
}
