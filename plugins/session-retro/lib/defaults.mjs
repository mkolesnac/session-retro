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
