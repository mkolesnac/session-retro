# Settings

A project tells session-retro three things about itself: where its committed tools live, where its multi-session run manifests are, and where its retro instructions file is. They sit in one file, `session-retro.json`, at the root of the project's main tree (the checkout that owns the `.git` folder, so a worktree reads the same file).

`session-retro setup` writes the file. Nobody edits it by hand: run `session-retro setup` again to change it. A project that has no file works too, on the defaults below. A file that does not match the schema stops every command that reads it, with the key at fault named.

The examples here use a notes app for hikers.

```json
{
  "instructions": "docs/retro.md",
  "runManifests": ["batches/*/manifest.json", "runs/*/run.json"],
  "scriptDirs": ["dev", "tools"],
  "version": 1
}
```

`setup` writes the keys in sorted order and leaves out every key whose value is its default. Every path in the file is relative to the main tree, uses `/`, and stays inside the project (no leading `/`, no `..`).

`session-retro config show` prints the effective settings with every path made absolute and each default marked. `session-retro config show --json` prints the same as data.

## `version`

The format of the file. It is `1`, and `setup` always writes it. A file with another version, or none, is refused.

How `setup` detects it: it does not. The plugin writes the one version it reads.

## `scriptDirs`

The folders that hold the project's committed tools: the scripts that a Bash call runs again and again. The profile ranks them by the wall time that every session waited on them, and counts a throwaway script that does what one of them already does as a duplicate. A list of paths relative to the main tree.

Default: whichever of `scripts`, `tools` and `bin` exist as tracked folders. An empty list is a valid value: the project has no committed tools.

How `setup` detects it:

- It takes every top-level tracked folder named `scripts`, `tools`, `bin`, `hack` or `dev` that holds at least one tracked script file (extensions `mjs`, `cjs`, `js`, `ts`, `py`, `sh`).
- It reads the Bash calls in this project's transcripts of the last 30 days. A folder that is not on the list above (a top-level folder, or a nested one named like those, such as `apps/site/scripts`) is offered when at least three sessions ran one of its tracked scripts. A script counts as run when a command names it after an interpreter (`node scripts/export.mjs`, `bash tools/pack.sh`, `npx tsx tools/lint.ts`, `deno run tools/sync.ts`) or by a path (`./tools/pack.sh`), the way `cd apps/site && node scripts/export.mjs` does too. A script that a command only mentions (`cat`, `grep`, a test runner's file argument), a test file and a fixture never count.
- A folder found only through the calls is not written. `setup` reports it as unsure, and the owner's answer comes back as `--script-dir <folder>`, once for each folder to add.

## `runManifests`

Globs, relative to the main tree, of JSON files that list the sessions of one run. Some work is spread over several Claude Code sessions (a run that is resumed after an interruption, a batch with a session per item), and a manifest names them together. The profile reads the manifest that lists the session it runs in and counts the whole run. A manifest is any JSON file with a top-level `sessions` array of session ids.

Glob syntax: `*` stands for any characters inside one path segment, `?` for one character, `**` as a whole segment for any number of folders (including none).

Default: `[]`. The profile then treats every session as a run of its own.

How `setup` detects it:

- It looks at every `.json` file under the main tree, at most four path segments deep (`runs/2027-01/run.json` is three), and skips `node_modules`, `.git` and every worktree folder of the project. Untracked and ignored files are included: run folders are often ignored by git.
- A file is a manifest when its top-level `sessions` array holds at least one id that has a transcript in this project.
- The manifests are grouped by shape. Files at the same depth with the same file name that differ in exactly one folder segment become one glob, with `*` in place of that segment. `runs/a/run.json` and `runs/b/run.json` give `runs/*/run.json`, and each run listing one session is enough. Where several segments differ, the files are split by the first of them and each part is grouped again.
- A glob that matches several files is written. A manifest that is alone in its shape is reported as unsure, with two candidates: the glob over its run folder, and the file itself. The owner's answer comes back as `--run-manifest <glob>`, once for each glob to add.

## `instructions`

The path of the project's retro instructions file: the prose in which the project describes its own harness (its gate runners, its hooks, its commands) so that a retro can propose changes that fit it. `docs/instructions.md` in the plugin describes the format. The file may be missing; the retro then falls back on what it can find in the project.

Default: `.claude/session-retro.md`.

How `setup` detects it:

- If `.claude/session-retro.md` exists, that is the value, and nothing else is searched.
- Otherwise `setup` looks for a Markdown file under `docs/` (at most three folders deep) whose first heading is `# Retro instructions`. One file is the value. Several are reported as unsure, and the owner picks one.
- `--instructions <path>` sets it, whatever the project holds.

## Running `setup` again

A valid `session-retro.json` is the starting point of the next run, so a value the owner chose earlier is never lost by accident:

- `scriptDirs` and `runManifests` keep every value in the file. Detection adds what it newly finds, and `--script-dir <folder>` and `--run-manifest <glob>` add more.
- `instructions` keeps the file's value. `--instructions <path>` replaces it.
- A value leaves the file only when a flag names it, `--remove-script-dir <folder>` or `--remove-run-manifest <glob>` (repeatable), or when it no longer exists: a `scriptDirs` folder that is no longer a tracked folder, a `runManifests` glob that no longer matches any file. `setup` prints these under "dropped from the file that was there", and `setup --json` lists them as `dropped: [{ key, value, why }]`.
- A value that is both added and removed in one call is refused.
- Detection runs on every call. A value removed with a flag that detection still finds (a folder named `scripts` that holds scripts, a glob that matches run manifests) is added back by the next run, so remove it again or leave it.
- A file that is not valid (not JSON, or a key at fault) is replaced by what detection finds. `setup` says so: "the file that is there is not valid and is replaced", and `--json` reports `existing: "invalid"` with `existingProblems`.

`--json` reports `existing` as `"absent"`, `"valid"` or `"invalid"`.

## State the commands keep

| What | Where |
| --- | --- |
| The settings file | `<main tree>/session-retro.json` |
| The cache of what earlier sessions' scripts did | `<user state folder>/script-history-cache.json` |
| The full JSON of the last profile of a session | `<system temp folder>/session-retro/<session id>.json` |
| The session watcher's notes: a finished session that looks worth a retro, not yet shown | `<user state folder>/watch/notes/<session id>.json` |
| What the session watcher did with each finished session | `<user state folder>/watch/log` |
| The session ledger: one line per profiled session (cost, wall and waiting time, opening command, the call the user stopped in its run and the run's commits, committed tools run, hook refusals, instruction files loaded, signals) | `<user state folder>/ledger.jsonl` |
| The fixes a retro recorded with `session-retro savings add`: the tool or hook, when, and what each earlier session spent on the job | `<user state folder>/fixes.jsonl` |
| A session `/session-retro:quiet` asked the watcher to skip, until it ends | `<user state folder>/watch/quiet/<session id>` |
| Project state a command writes | `<main tree>/.session-retro/` (no command writes any today) |

The user state folder is `~/.cache/session-retro/<project slug>/`. When `CLAUDE_CONFIG_DIR` names a configuration folder other than `~/.claude`, such as a second Claude account's, that folder's sessions are other sessions, and its user state folder is `~/.cache/session-retro/configs/<config slug>/<project slug>/` instead, the config slug made from the configuration folder's absolute path by the same rule as the project slug. `session-retro config show` prints the folder in use. Before user state was kept per configuration folder, every folder wrote the default folder's ledger; so the first time another folder's ledger is read or written, it is made from that one, once: the lines of the sessions whose transcripts are in that folder's `projects/`, as they were written. The default folder's ledger is left as it is.

The project slug is the main tree's absolute path with every character that is not a letter or a digit replaced by `-`. It is also the name Claude Code gives the project's transcript folder, so a worktree session (whose folder name is the slug followed by `--` and the worktree's name) belongs to the same project.

## Environment variables

| Variable | Meaning |
| --- | --- |
| `CLAUDE_CODE_SESSION_ID` | The session `session-retro profile` profiles when no `--session <id>` names another. Claude Code sets it for every Bash call, so the session a command runs in needs no argument. |
| `SESSION_RETRO_SESSION_ID` | Another session for `session-retro profile` to profile, in place of `CLAUDE_CODE_SESSION_ID`, when no `--session` is given: a test's or an eval case's fixture session. |
| `EVAL_SESSION_RETRO_SESSION_ID` | The same, read when `SESSION_RETRO_SESSION_ID` is not set: an eval case of `claude plugin eval` may only pass variables named `EVAL_*`. |
| `CLAUDE_CONFIG_DIR` | Claude Code's configuration folder, in place of `~/.claude`. Where it is set, the transcripts are read from its `projects/` folder and the installed plugins from its `plugins/` folder, and a folder other than `~/.claude` gets a user state folder of its own (see "State the commands keep"). |
| `SESSION_RETRO_PROJECTS_DIR` | The folder that holds the transcript folders, in place of `~/.claude/projects`. Tests and reproducible runs set it. |
| `EVAL_SESSION_RETRO_PROJECTS_DIR` | The same, read when `SESSION_RETRO_PROJECTS_DIR` is not set: an eval case of `claude plugin eval` may only pass variables named `EVAL_*`. A relative path in either is taken from the working directory. |
| `CLAUDE_PLUGIN_OPTION_WATCH` | The plugin option `watch` (a row in Claude Code's `/config`), as Claude Code gives it to the plugin's hooks. `false` turns the session watcher off; unset means on. It is the user's, not the project's, so it is not a key of this file. |
| `SESSION_RETRO_PLUGIN_ROOT` | Set by the dispatcher for the tool it starts: the plugin's root. Nothing sets it by hand. |
