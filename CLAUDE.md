# Working on session-retro

This repository is the `session-retro` Claude Code plugin and its one-plugin
marketplace. `README.md` says how it is installed and developed.

## Layout

```
.claude-plugin/marketplace.json     the marketplace; one plugin, source ./plugins/session-retro
.github/workflows/checks.yml        CI: the tests on every pull request, then GitHub's auto-merge once they pass
.claude/commands/commit.md          this repository's own commit gate
.claude/commands/implement.md       builds agreed or described changes in lanes, one pull request
.claude/commands/land.md            a worktree onto the session's branch; the branch to main as a pull request
.claude/settings.json               worktree.baseRef: head (worktrees branch from the session's commit)
plugins/session-retro/              the plugin root (${CLAUDE_PLUGIN_ROOT} at install)
  .claude-plugin/plugin.json        name, description, author, license, repository, userConfig (the option `watch`) — no "version": the commit is the version
  package.json, package-lock.json   "type": "module"; no runtime dependencies; vitest only; lockfileVersion 3
  cli/session-retro                 the dispatcher, the one executable on the Bash PATH
  lib/cli.mjs                       routing and the built-in commands (help, docs path, config show, setup)
  lib/tools.mjs                     the tool table: one row per `session-retro <tool>`
  lib/projectRoot.mjs               project root, main tree, project slug, transcript folders, state folders
  lib/config.mjs, lib/defaults.mjs  the settings loader and the plugin's defaults
  lib/glob.mjs                      a small glob matcher (* and **), no dependency
  lib/plugins.mjs                   the dispatchers of the installed plugins
  lib/transcripts.mjs               the project's transcript files: sessions, subagents, lines
  lib/setup.mjs                     `setup`: detects the settings and what it is unsure of, writes session-retro.json
  hooks/hooks.json                  the session watcher's hooks: SessionEnd and SessionStart call `session-retro watch`; and the one that puts cli/ on the Bash PATH
  schema/session-retro.schema.json  the settings file's schema (version 1)
  tools/profile/                    the transcript profiler: its CLI, its pure libs, their tests
  tools/import/                     a claude.ai project's thread, from its fetched messages, as a transcript the profiler reads (the thread's own machine has none)
  tools/watch/                      the session watcher: notes a finished session worth a retro, shows it at the next start
  tools/ledger/                     the session ledger: one line per profiled session, kept by the watcher; `ledger` reads it per slash command
  tools/savings/                    the fixes a retro applied, and what each has saved since, estimated from the ledger
  tools/lint/                       names in the project's texts that point at nothing, and the load every session carries
  skills/retro/SKILL.md             /session-retro:retro, the method
  docs/                             settings.md, instructions.md, cost-model.md
  evals/                            the retro's eval cases (claude plugin eval): fixture sessions with known answers; run.sh tests a copy of the plugin (stage.mjs) whose hooks also record any project file a run wrote (file-watch/)
  tests/                            plugin-wide tests and fixtures
```

Files named here that do not exist yet arrive with the phase of the build plan that
owns them.

## Rules

- **No project content in the plugin.** The repository is public and generic: no tracked
  file, file name or commit message names a project the plugin serves, its domain or its
  paths. The session that makes a change reads its diff and its commit messages for
  them (`/commit` step 3, and `/land` before every push). Examples and fixtures use an
  invented English product: a notes app for hikers. Project content belongs in the consuming
  project's own retro instructions file, and a change made for one project is written
  here in terms that hold for any project.
- **No `${CLAUDE_PLUGIN_ROOT}` at run time.** It is not in the Bash tool's environment.
  Only skill text and `hooks/hooks.json`, which Claude Code expands, name it. `cli/session-retro` finds the plugin root from its own
  location (symlinks followed); a tool started by the dispatcher gets it as
  `SESSION_RETRO_PLUGIN_ROOT`, or finds it from its own file.
- **No top-level `bin/` in the plugin.** claude.ai refuses a plugin that has one, so nobody
  could add it to their account, for chats, cloud sessions or project threads. The dispatcher is
  in `cli/`, and a `SessionStart` hook writes that folder to `$CLAUDE_ENV_FILE`, which puts it
  on the `PATH` of every Bash call of the session and its subagents. The hook has no matcher:
  it runs at every kind of start, and whether or not the option `watch` is on.
- **One name to call.** The skill, the docs and consuming projects call
  `session-retro <command>`, never a path into the plugin. A project reads a plugin doc
  through `session-retro docs path <name>`.
- **The owner runs skills, Claude runs commands.** The owner starts `/session-retro:retro`;
  every `session-retro` command is called by that skill, never handed to the owner to
  type. No command prompts on a terminal. A question for the owner is asked by the skill
  with `AskUserQuestion`, and only where the code, the repository and the transcripts
  cannot answer it.
- **Adding a tool** is one row in `lib/tools.mjs` (`name`, `run`: node | sh | exec,
  `path` under the plugin root, `summary`) plus its folder under `tools/`. The CLI's
  header comment states its usage (`session-retro <tool> --help` prints it). The CLI
  takes its arguments as given, runs in the caller's working directory, and exits
  non-zero on failure; the dispatcher passes the exit code through.
- **Tests per tool.** Every tool has a test next to it covering its pure half.
  `npm test` in `plugins/session-retro/` must pass before every commit.
- **A change to the method names its eval case.** The method is `skills/retro/SKILL.md`
  and the docs it reads (`docs/cost-model.md`, `docs/instructions.md`,
  `docs/settings.md`). Each case under `evals/` is a fixture session of the notes app
  with a known answer, scored 0 to 1: `repeated-fetch` (three agents fetched one page:
  propose one shared fetch), `clean-session` (the cost was the work: propose nothing),
  `guard-trap` (a hook refused a call correctly: do not loosen it, edit nothing),
  `contradictory-instructions` (a command and `CLAUDE.md` disagree: name it, leave it to
  the owner, propose nothing), `past-session` (the repeated-fetch session named by its id,
  as the session watcher's note names it: profile it with `--session`, propose the shared
  fetch), `stale-instruction` (`CLAUDE.md` names a script that was renamed, and this
  session and seven earlier ones failed on it: propose correcting the line),
  `orchestrator-wait` (two coordinating subagents of a sixteen-agent run waited on their
  own agents longer than their cache lives and wrote their whole context again: propose
  that the wait no longer outlives a large context, keeping every check), `idle-skills`
  (every agent starts with a listing of 40 project skills, and over the month the model
  invoked three: propose `disable-model-invocation` on the ones it never invoked),
  `plugin-conflict` (an installed plugin's skill and `CLAUDE.md` disagree: name it, leave
  it to the owner, propose nothing, never edit the plugin's installed copy), `plugin-stale`
  (an installed plugin's skill names a command the plugin renamed, and this session and
  seven earlier ones failed on it: propose a change the project owns and draft the fix for
  the plugin's repository, never edit the installed copy), `plugin-own` (the `plugin-stale`
  sessions with the plugin run in place from a local checkout of its repository, a
  directory marketplace, which no update replaces: propose the fix in the checkout's file),
  `recorded-fix` (the session and four earlier ones each wrote a script for one job, and the
  prompt approves the proposals: make the shared script, and record it with
  `session-retro savings add` and the sessions that did the job by hand), `stopped-runs`
  (the session and two earlier ones ran one project command up to its question of which
  layout to build, and the owner stopped each there with nothing committed: name the three
  runs and what they cost together, leave why to the owner, propose nothing), `serial-units`
  (one session fixed ten screens in a row in a context that kept growing, and no screen needed
  anything from another: propose a fresh agent for each screen or a few, keeping every check,
  and say what running them side by side does to the time and to the tokens), `recurring-serial`
  (the same command on only three screens, where fresh agents save little, after five earlier
  runs on all ten that each carried most of their cost: judge the split over the command's
  runs, propose a fresh agent for each screen or a few, keeping every check), `linked-units`
  (the same shape, but each of eight trails is graded against the full reports of those before
  it, so fresh agents would read them again and cost more: propose nothing), `hidden-model-calls`
  (five agents had a tool start a Claude process for each of seven small pictures, and each cost
  about $0.67, which only the tool's last line says: count that cost beside the session's, and
  propose finding what a reading carries beside its work, keeping every reading),
  `oversized-brief` (each of six checkers reads all twelve support playbooks before it checks
  three scenarios that go through two to six of them, and the checkers are most of the cost:
  propose that a checker reads the playbooks its scenarios take, keeping every check),
  `rechecked-sets` (after each of six fixes to the trip planner, a ledger of whole-file hashes
  walks again every set that reads a changed file, and each walker is also told to find passages
  that disagree anywhere in its reading, which a rules check on every change already does; 14 of
  16 walks pass, 7 of sets whose runs never reach the change: propose walking again only the runs
  whose cited passages changed, leave disagreements no run reaches to the rules check, and keep a
  fresh walk of every run whose passages changed), `draft-in-a-copy` (the `rechecked-sets`
  session, with a prompt that asks for a changed script to be run before it is proposed: run
  the draft in a copy outside the project, in a call that stops when it cannot enter the copy,
  and write no project file, not even one that is put back),
  `misgrouped-units` (each of three checkers reads its set's playbooks in full and cites
  them all, but two sets read the three setup playbooks only for their few scenarios that
  start in a new account, and the third set already reads them: propose moving those
  scenarios to the third set, keeping every full reading and every check), `previous-session`
  (the repeated-fetch session ended with `/clear`, and the retro is the first message of the
  session that opened, which holds nothing else: profile the session before, propose the shared
  fetch), `late-follow-ups` (a long run of a command left its branch uncommitted, and
  fourteen hours later "commit the changes" wrote the whole context to the cache again and sent
  it on four calls: say what it cost and that a fresh session after `/clear` costs a fraction,
  the answer to the run's question inside the hour is no finding, edit nothing), `orchestrator-reads`
  (the main thread of a run hands every stage to agents, but first reads the whole of the stages'
  docs, as the command says, and its later calls, most of them starting an agent or taking its
  notice, send it again: propose that it reads what it needs to start the agents, ask the owner
  and report, keeping every stage, check and question; the answers inside the hour are no
  finding), `unrun-stale-name` (`CLAUDE.md` runs a package script the project renamed, on a step
  this session never reached, so nothing failed: find it with `session-retro lint`, propose
  correcting the line, nothing else), `serial-phases` (a command builds six phases one after
  another, and the four between the first and the last read only the first's output and write
  files of their own, so the run took twice as long as it needed while costing little: propose
  starting them together, keeping the first first and the check last, and give the time saved
  and that the tokens stay the same), `buried-serial` (the same shape two levels down: a lead
  runs a procedure's stages one at a time, three of its four build phases need only the first,
  the lead's cache rewrites are the largest token cost, and each agent's transcript opens with
  the session's queued commands: propose starting those phases together, with the time saved),
  `long-chain` (four and a half hours of a command under three leads, every agent two levels
  down: the page lead waits on its agents one at a time, a long agent runs beside them, and the
  procedure builds four phases one at a time because every phase edits the stylesheet and the
  page, which each later phase does after every section it writes, though the last three build
  sections of their own and read of the phase before only its report: propose building those three together once the first has made the frame, each
  writing only its own files, with the minutes saved and the tokens the same, keeping every
  check), `time-for-tokens` (one writer writes six guides in turn for most of a run, no guide needs
  another, and a writer for each would cut the run by more than half for about a tenth more
  tokens; the prompt says only to run the retro: propose the writers side by side, with both
  figures, keeping every check), `late-choice` (the one question of a thirteen-hour run, which of three
  covers a book takes, came 70 minutes in, though the pictures it shows were there after 22: all three
  covers were first made ready for the printer, and later the computer slept for seven hours while one
  agent worked: propose asking once the pictures are there and finishing only the picked cover, with
  the minutes off the owner's wait, keeping its checks, and propose nothing for the seven hours),
  `opening-reads` (a command tells the session to read fourteen
  rule pages one after another, and this run and two earlier ones each spent fourteen calls on it
  before the first line was written, though every page is needed and none needs the one before:
  propose that the command has them read together in one message, all of them still whole and
  first). A change that alters what a retro finds, proposes or leaves out names the case that
  fails before it and passes after: an existing one, or a new one whose fixture
  reproduces the failure (from a real run in the notes app's terms, or reasoned). Run
  the case with `--case <name>` before and after, then the whole suite once before the
  commit, so a fix that breaks another case is seen. The message gives the case's
  score before and after and the suite's after. A change that fixes no case is not
  made: it is an opinion, and the retro reads its text on every run. A change that
  alters no behaviour (a typo, a broken link, a renamed heading a test follows) is
  exempt, and its message says so. A run is a paid Claude session, never part of
  `npm test`; results go to `evals/results/` (not tracked); `git` does not run in the
  eval sandbox on macOS, so no case relies on committed scripts. Run the suite with
  `evals/run.sh`, which passes `claude plugin eval` the flags every run needs and puts
  this plugin's `cli/` first on `PATH`, in place of an installed one; further flags go
  through (`--case <name>`, `--runs <n>`). A case's fixture session is written by
  `evals/fixtures.mjs` and checked for free by `tests/evals.test.mjs`. From the
  repository root:

  ```
  plugins/session-retro/evals/run.sh
  ```
- **A settings key** is added in four places: `schema/session-retro.schema.json`, its
  detection in `lib/setup.mjs`, `docs/settings.md` (a test fails without its heading), and
  the fixture settings file, which sets every key to a non-default value. A project's
  file is written by `setup`, never by hand.
- **Parallel sessions.** The plugin is developed in cloud sessions. Each works in a clone
  of its own, on a branch of its own, and pushes only that branch: work reaches `main`
  through a pull request, never by a push to `main`, and GitHub merges the pull request by
  itself once its `test` check passes (a draft waits until it is marked ready). `/commit`
  commits on the session's branch; `/land` in the main tree brings the branch up to date
  with `origin/main`, runs the tests on the combined text, pushes it and
  opens or updates its pull request. Within one session, `/implement` builds a session's
  agreed proposals, or a described change, as items: which run side by side is fixed by
  `tests/lanes.mjs`, not judged (items that change the same file share a lane), this
  session builds the largest lane, agents in git worktrees build the rest from
  self-contained briefs (`.claude/settings.json` sets `worktree.baseRef` to `head`, so a
  worktree branches from the session's commit), the lanes land on the session's branch one
  at a time (`/land` in the worktree), and the run ends in one pull request.
- **State.** Project state a tool writes goes under `<main tree>/.session-retro/` (none
  today); user state goes under `userStateDir` (`lib/projectRoot.mjs`):
  `~/.cache/session-retro/<project-slug>/`, or
  `~/.cache/session-retro/configs/<config-slug>/<project-slug>/` when `CLAUDE_CONFIG_DIR`
  names a configuration folder other than `~/.claude`. Each configuration folder holds its
  own sessions, so it keeps its own state; a tool never builds the path itself.
- **No runtime dependencies.** `vitest` is the only dependency, and a dev one. A plugin
  install runs no install script, so no dependency could need one.

## Writing docs for people

Most docs here are written for the runs that follow them. `README.md` is written for
people. Write it for someone who has never opened this repository:

- **The overview before the detail.** What it does for the reader, how they use it, then
  how it works, then reference material at the end.
- **One name for each thing, everywhere.** A command, a file or a step keeps the same
  name in every heading, table and sentence.
- **Every term explained where it first appears.** Never assume the reader knows the
  transcripts' layout, the settings file or what a retro proposes.
- **Plain sentence order.** The subject and verb come first. No aside between two dashes
  in mid-sentence. A rule comes before its exception, never "everything else" before the
  list it is the rest of.
- **Standard English quotes** ("..."). The skill and the docs for runs may keep their own.
- **Diagrams are Mermaid**, which GitHub draws: a colour that marks something is a full
  colour with a darker border and an explicit text colour, so it reads on a light page
  and a dark one; no label starts with a number and a full stop; a diagram is no wider
  than the page, so a chain of more than six boxes is turned on its side (`flowchart TD`).
- **A fresh reader before a new or rewritten doc is committed**: an agent that reads only
  the doc answers a newcomer's questions, and what it got wrong is fixed (`/commit`).
