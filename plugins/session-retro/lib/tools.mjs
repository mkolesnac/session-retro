/**
 * The dispatcher's tool table: one row per `session-retro <name>` command
 * that runs a program shipped in the plugin. A new tool is one new row.
 *
 *   name     the command name
 *   run      how the program is started:
 *              'node' — `node <path> [args]` with the dispatcher's own Node
 *              'sh'   — `sh <path> [args]` (a shell script)
 *              'exec' — the file itself, which must be executable
 *   path     the program, relative to the plugin root
 *   summary  one line for `session-retro help`
 *   missing  optional: what to print when `path` is not in the plugin
 *
 * The program runs in the caller's working directory with the caller's
 * arguments and stdio; SESSION_RETRO_PLUGIN_ROOT is set to the plugin root.
 * Its exit code is the dispatcher's.
 */
export const TOOLS = [
  {
    name: 'profile',
    run: 'node',
    path: 'tools/profile/profile.mjs',
    summary: 'cost and wait profile of this session: per-agent tokens, repeats, friction, script history',
  },
  {
    name: 'import',
    run: 'node',
    path: 'tools/import/import.mjs',
    summary: 'a claude.ai project\'s thread, from its fetched messages, as a transcript the other commands read',
  },
  {
    name: 'watch',
    run: 'node',
    path: 'tools/watch/watch.mjs',
    summary: 'the session watcher the plugin\'s hooks call: notes a finished session worth a retro, shows it at the next start',
  },
  {
    name: 'ledger',
    run: 'node',
    path: 'tools/ledger/ledger.mjs',
    summary: 'cost and time of the project\'s sessions per slash command that opened them, from the session ledger',
  },
  {
    name: 'savings',
    run: 'node',
    path: 'tools/savings/savings.mjs',
    summary: 'what the fixes a retro made have saved since, estimated from the session ledger; `savings add` records a fix',
  },
  {
    name: 'lint',
    run: 'node',
    path: 'tools/lint/lint.mjs',
    summary: 'names in the project\'s instructions, commands, skills and hooks that point at nothing, and the load every session carries',
  },
];
