/**
 * The plugin's defaults: every value a settings key takes when the settings
 * file is missing or leaves the key out. `docs/settings.md` documents each one;
 * `session-retro config show` marks which effective values are these.
 *
 * Plain data only, so `config show` can print it.
 */

/** The settings file's version this plugin reads and `setup` writes. */
export const SETTINGS_VERSION = 1;

/**
 * `scriptDirs` has no fixed default: it is whichever of these folders exist as
 * tracked directories of the project, in this order.
 */
export const SCRIPT_DIR_CANDIDATES = ['scripts', 'tools', 'bin'];

/**
 * The folder names `setup` treats as script folders: a top-level tracked folder with
 * one of these names that holds a script file is detected as one, and a nested tracked
 * folder with one of them (`apps/site/scripts`) is offered when the project's Bash calls
 * ran its scripts.
 */
export const SETUP_SCRIPT_DIR_NAMES = ['scripts', 'tools', 'bin', 'hack', 'dev'];

/** In how many sessions the Bash calls must have run a folder's scripts for `setup` to offer the folder. */
export const SETUP_MIN_SCRIPT_SESSIONS = 3;

/** `setup` looks for run manifests in files at most this many path segments deep (`a/b/c/run.json` is 4). */
export const SETUP_MANIFEST_MAX_SEGMENTS = 4;

/** The first heading of a retro instructions file. */
export const INSTRUCTIONS_HEADING = '# Retro instructions';

/** The extensions of a script file: what counts as a committed tool. */
export const SCRIPT_EXTENSIONS = ['mjs', 'cjs', 'js', 'ts', 'py', 'sh'];

export const DEFAULTS = {
  /** Globs of JSON files whose `sessions` array lists the sessions of one multi-session run. */
  runManifests: [],
  /** The project's retro instructions file, relative to the main tree. */
  instructions: '.claude/session-retro.md',
  /** How many days of other sessions the script-history pass reads. */
  historyDays: 30,
  /** How many rows each section of the profile lists. */
  top: 15,
};
