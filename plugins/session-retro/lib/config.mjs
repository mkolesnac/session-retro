/**
 * The settings loader. The settings file is `session-retro.json` at the main
 * tree's root (version 1, written by `session-retro setup`). A missing file means
 * every default; a file that does not validate against schema/session-retro.schema.json
 * (or names a path outside the project) is a RetroError that names the key at fault.
 *
 * `loadConfig` returns the effective settings with the project's places;
 * `describeConfig` is what `session-retro config show` prints: every path made
 * absolute, each value marked when it is the default.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULTS, SCRIPT_DIR_CANDIDATES, SETTINGS_VERSION } from './defaults.mjs';
import { RetroError } from './errors.mjs';
import { projectContext } from './projectRoot.mjs';
import { applyDefaults, validate } from './schemaCheck.mjs';

/** The plugin root, from this file's own location (symlinks followed). */
export const PLUGIN_ROOT = resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), '..');

export function loadSchema(pluginRoot = PLUGIN_ROOT) {
  return JSON.parse(readFileSync(join(pluginRoot, 'schema', 'session-retro.schema.json'), 'utf8'));
}

/** The tracked files of the checkout at `cwd`, as `/`-separated relative paths; empty outside git. */
export function trackedFiles(cwd) {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

/** Every directory that holds a tracked file, directly or below (`a/b` and `a` for `a/b/c.txt`). */
export function trackedDirsOf(files) {
  const dirs = new Set();
  for (const f of files) {
    let i = f.lastIndexOf('/');
    while (i > 0) {
      const dir = f.slice(0, i);
      if (dirs.has(dir)) break;
      dirs.add(dir);
      i = dir.lastIndexOf('/');
    }
  }
  return dirs;
}

/** The default `scriptDirs`: whichever of scripts, tools and bin are tracked directories. */
export function defaultScriptDirs(trackedDirs) {
  return SCRIPT_DIR_CANDIDATES.filter((d) => trackedDirs.has(d));
}

/** Null when `raw` is a version-1 file; otherwise the reason it is not one. */
export function versionProblem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'is not a settings object';
  if (raw.version === SETTINGS_VERSION) return null;
  return raw.version === undefined ? 'has no "version" (this plugin reads version 1)' : `has version ${JSON.stringify(raw.version)} (this plugin reads version 1)`;
}

/** A path setting that must stay inside the project: relative, no `..`. */
function pathProblem(value) {
  if (isAbsolute(value)) return 'must be relative to the main tree, not absolute';
  if (value.split(/[\\/]/).includes('..')) return 'must stay inside the project (no ..)';
  return null;
}

/** The schema's errors, then the checks it cannot express: [{ path, message }]. */
export function validateSettings(raw, { schema = loadSchema() } = {}) {
  const old = versionProblem(raw);
  if (old) return [{ path: 'version', message: old }];
  const errors = validate(raw, schema);
  if (errors.length) return errors;
  const semantic = [];
  const check = (path, value) => {
    const problem = pathProblem(value);
    if (problem) semantic.push({ path, message: problem });
  };
  (raw.scriptDirs ?? []).forEach((d, i) => check(`scriptDirs[${i}]`, d));
  if (raw.instructions !== undefined) check('instructions', raw.instructions);
  (raw.runManifests ?? []).forEach((g, i) => check(`runManifests[${i}]`, g));
  return semantic;
}

/**
 * The effective settings of a raw file (or null for none), given the project's tracked directories:
 * { scriptDirs, runManifests, instructions, isDefault: { <key>: boolean } }.
 */
export function effectiveSettings(raw, trackedDirs) {
  const schema = loadSchema();
  const withDefaults = raw ? applyDefaults(raw, schema) : applyDefaults({ version: SETTINGS_VERSION }, schema);
  const has = (k) => raw != null && raw[k] !== undefined;
  return {
    scriptDirs: has('scriptDirs') ? withDefaults.scriptDirs.map(stripSlashes) : defaultScriptDirs(trackedDirs),
    runManifests: withDefaults.runManifests ?? DEFAULTS.runManifests,
    instructions: withDefaults.instructions ?? DEFAULTS.instructions,
    isDefault: {
      scriptDirs: !has('scriptDirs'),
      runManifests: !has('runManifests'),
      instructions: !has('instructions'),
    },
  };
}

const stripSlashes = (p) => p.replace(/^\.\//, '').replace(/\/+$/, '');

/** Reads the settings file: null when absent; a RetroError naming the file when unreadable or invalid. */
export function readSettingsFile(path) {
  if (!existsSync(path)) return null;
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new RetroError(`${path} is not valid JSON: ${err.message}`);
  }
  const errors = validateSettings(raw);
  if (errors.length) {
    throw new RetroError(`${path} is invalid (${errors.length} problem${errors.length === 1 ? '' : 's'}); \`session-retro setup\` writes it again:`, {
      details: errors.map((e) => `${e.path}: ${e.message}`),
    });
  }
  return raw;
}

/**
 * Everything a command needs about the project and its settings. `settingsFile`
 * (the `--settings` flag) replaces the main tree's session-retro.json and is
 * resolved against `cwd`; it must exist.
 */
export function loadConfig({ cwd = process.cwd(), env = process.env, settingsFile = null } = {}) {
  const ctx = projectContext(cwd, env);
  let settingsPath = ctx.settingsPath;
  if (settingsFile) {
    settingsPath = resolve(cwd, settingsFile);
    if (!existsSync(settingsPath)) throw new RetroError(`--settings: ${settingsPath} does not exist`);
  }
  const raw = readSettingsFile(settingsPath);
  const tracked = trackedFiles(ctx.projectRoot);
  const trackedDirs = trackedDirsOf(tracked);
  const settings = effectiveSettings(raw, trackedDirs);
  return {
    ...ctx,
    settingsPath,
    settingsFound: raw !== null,
    ...settings,
    trackedFiles: tracked,
    trackedDirs,
    instructionsPath: join(ctx.mainTree, settings.instructions),
  };
}

/** The lines `session-retro config show` prints. */
export function describeConfig(config) {
  const mark = (key, why) => (config.isDefault[key] ? `  [default${why ? `: ${why}` : ''}]` : '');
  const list = (items) => (items.length ? items.join(', ') : '(none)');
  return [
    `settings file   ${config.settingsPath}  (${config.settingsFound ? 'read' : 'absent: every setting is its default'})`,
    `project root    ${config.projectRoot}`,
    `main tree       ${config.mainTree}`,
    `project slug    ${config.projectSlug}`,
    `transcripts     ${config.transcriptDirs.length} folder(s)${config.transcriptDirs.length ? `: ${config.transcriptDirs.join(', ')}` : ''}`,
    `user state      ${config.userStateDir}`,
    '',
    `scriptDirs      ${list(config.scriptDirs.map((d) => join(config.mainTree, d)))}${mark('scriptDirs', 'the tracked folders among scripts, tools, bin')}`,
    `runManifests    ${list(config.runManifests.map((g) => join(config.mainTree, g)))}${mark('runManifests')}`,
    `instructions    ${config.instructionsPath}  (${existsSync(config.instructionsPath) ? 'present' : 'absent'})${mark('instructions')}`,
  ];
}

/** `config show` as data: the effective settings with absolute paths and their default marks. */
export function configAsJson(config) {
  return {
    settingsFile: config.settingsPath,
    settingsFound: config.settingsFound,
    projectRoot: config.projectRoot,
    mainTree: config.mainTree,
    projectSlug: config.projectSlug,
    transcriptDirs: config.transcriptDirs,
    userStateDir: config.userStateDir,
    settings: {
      scriptDirs: config.scriptDirs.map((d) => join(config.mainTree, d)),
      runManifests: config.runManifests.map((g) => join(config.mainTree, g)),
      instructions: config.instructionsPath,
    },
    isDefault: config.isDefault,
  };
}
