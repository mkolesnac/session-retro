# Retro instructions

The retro instructions file is the one place a project describes its own harness to the retro: where its source-fetching scripts, hooks, checkers and gate runners are, which command holds its knowledge, which guards must never be loosened. The retro's method is generic. This file is how it fits one project, so that a proposal names the project's real files and wires a new check into the project's real gates.

The file is optional. Without it the retro finds the project's equivalents itself (package scripts, a pre-commit hook, CI configuration) and says what it found. When a run has to discover such a fact, it offers once to write it here.

Its path is the settings key `instructions` (default `.claude/session-retro.md`; see `session-retro docs path settings`). The examples below use a notes app for hikers.

## Format

The file is Markdown and has three kinds of part.

1. **The first heading is `# Retro instructions`.** This is how `session-retro setup` recognizes a file kept somewhere other than the default path.
2. **`## Harness`** holds one bullet per fact, each starting with a bold lead-in from the list below. The retro reads the bullets by their lead-in, so the lead-in is written exactly as shown. A bullet the project has no answer for is left out.
3. **`## Step 1` to `## Step 5`** each bind one step of the retro. The run follows the section of the step it is on, in addition to the skill's own text. `## Step 2` binds Steps 2, 2a and 2b. Any other `##` section is a project note that binds the whole run.

The lead-ins of the Harness bullets:

- **Source tools**: the folders or commands that fetch an outside source for the agents, which a new source-fetching script should be modelled on.
- **Hooks**: where the project's hooks are configured and kept, and anything the retro must know before proposing one.
- **Checkers**: where checkers and ratchet tests live.
- **Gate runners**: the scripts or commands that run the project's checks before a commit or a merge. A new checker must be wired into every one listed.
- **Example check**: one existing check to model a new one on.
- **Commit**: how the project commits, and the gate that runs first.
- **Landing**: how finished work reaches the main branch, and the gate that runs first.
- **Knowledge command**: the command that writes learnings into the project's instruction files. A finding that needs judgement is named for it.
- **Safety guards**: the hooks and rules over isolation, shared state, credentials or deployment, which the retro never proposes to loosen.
- **Agent naming**: how a multi-agent run names its agents, so that the profile's agent names can be read as stages or items.

## A step section

A step section holds rules or facts for that step only. For example:

```markdown
## Step 4

Changes to `/audit-trails` that change what it looks for bump `RULES_VERSION` in
`tools/audit/rules.mjs`. Changes to how it runs do not. Say which each proposal is.
```

## A complete example

This is the instructions file of the invented hiking-notes app, `trailnotes`. It sits at `.claude/session-retro.md`.

```markdown
# Retro instructions

## Harness

- **Source tools**: `tools/fetch/` holds one script per outside source (the trail
  registry, the weather service). Each has its facts in its header comment and a
  cache under `.cache/fetch/`.
- **Hooks**: configured in `.claude/settings.json`, scripts in `.claude/hooks/`.
- **Checkers**: `tools/checks/` (one `.mjs` per rule) and the ratchet tests beside the
  code they guard (`src/**/*.ratchet.test.ts`).
- **Gate runners**: `tools/checks/pre-commit.mjs` (run by `/commit`) and
  `tools/checks/pre-merge.mjs` (run by `/land`). A new checker is registered in both.
- **Example check**: `src/dates/noLocalMidnight.ratchet.test.ts`, which scans the
  tree, keeps a baseline of known hits, and names the fix in its message.
- **Commit**: `/commit`, which runs `tools/checks/pre-commit.mjs` before it commits.
- **Landing**: `/land`, which merges the branch after `tools/checks/pre-merge.mjs`.
- **Knowledge command**: `/capture-learnings`, which routes prose into `CLAUDE.md`
  and the skills under `.claude/skills/`.
- **Safety guards**: `.claude/hooks/no-main-edits.sh` (no edits on the main branch),
  `.claude/hooks/prod-guard.sh` (no command naming the production database), and the
  rule in `CLAUDE.md` that only one test run is live at a time.
- **Agent naming**: a batch run names its agents `export <trail id>` and
  `check <trail id>`, so compare an export agent with another export agent.

## Step 4

`/audit-trails` carries `RULES_VERSION` in `tools/audit/rules.mjs`. A change to what
the audit looks for bumps it; a change to how it runs (briefing, batching, file
layout) does not. Say which each proposal is.

## Notes

Test runs share one emulator, so two runs at once make each other fail. Do not
propose a check that starts a second emulator.
```

The facts in it are the ones a retro would otherwise have to guess: the checkers are wired into two gate runners, so a new one goes into both, and the safety guards are listed so that no proposal loosens them.
