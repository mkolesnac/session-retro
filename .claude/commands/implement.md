---
description: Build a change to the plugin and bring it to main as one pull request. The change is what this session proposed and the owner agreed to, or a change described in the arguments, which it plans first. The items are sorted into lanes by fixed rules, approved once at a checkpoint, built side by side (this session one lane, agents the rest, each in a worktree), landed on the session's branch one at a time, and pushed as one pull request
argument-hint: "[item numbers from this session, or a description of the change]"
---

# Implement

This command builds changes to the plugin, lands them on the session's branch and brings
that branch to `main` as one pull request, which the owner merges. The owner answers
questions and approves once, at the checkpoint (step 3), and types nothing else.
`$ARGUMENTS` says what to build:

- **nothing:** every item this session proposed and the owner agreed to;
- **item numbers** (`1-3`, `2 4`): those of this session's proposals;
- **anything else** is a description of a change (`a --json flag on profile`): step 1
  plans it first, as items, from the repository.

What runs side by side is decided by `tests/lanes.mjs`, not by judgement: items that change
the same file share a lane, an item goes after the item it builds on, every other item gets
a lane of its own. This session builds the largest lane; agents build the others, each in a
worktree of its own; the lanes land on the session's branch one at a time, through `/land`,
which checks each on the combined text; then `/land` in the main tree pushes the branch and
opens its pull request (`CLAUDE.md` → "Parallel sessions"). Nothing is merged here.

## Step 0: A clean start

The agents' worktrees branch from this session's current commit
(`.claude/settings.json` → `worktree.baseRef`), on the session's branch. Check:

```
git rev-parse --git-dir --git-common-dir --abbrev-ref HEAD
git status --porcelain
```

- **In a worktree** (the first two differ): land it first (`/land`, Skill tool), which
  leaves the session in the main tree.
- **On `main`:** switch to the branch the session was given to work on
  (`git switch -c <branch>`; a cloud session's instructions name it). Nothing is built on
  `main`.
- **Uncommitted changes:** ask the owner whether they belong to this change, and commit
  them first (`/commit`, Skill tool) or leave them out of the build.

Commits already on the session's branch are where every lane starts, and go into the same
pull request. Note the session's branch and its commit (`git rev-parse HEAD`): the briefs
name them.

## Step 1: The items

**From this session's proposals** (no arguments, or item numbers): list them one line each,
numbered as the conversation numbered them. Leave out, and say so:

- what the owner declined, or has not agreed to;
- what waits on a result nobody has yet (an item to be decided by what another item
  measures or finds): it is reported as waiting, with what it waits on.

**From a description:** plan it here, before anything is built. Read `CLAUDE.md` and every
file the change reaches, in full, with what points to it (`grep` for its name, its
headings, the command or setting it adds). Then write the change as items, each one commit,
each with what changes, why, what you considered and ruled out, and its files. Plan the
change whole: what the description asks for, with everything the repository's rules make it
touch, not a first part of it. A part that cannot be decided before another is built or
measured is an item held back as waiting.

Either way: where an item still holds a choice nothing settled (two ways to do it, a name,
a scope), ask the owner, all such questions at once (`AskUserQuestion`), now: an agent
cannot ask, and a brief must never leave its reader to guess.

## Step 2: The lanes

For each item, name every file it will change or create (repository-relative paths) and the
items it builds on. A file this repository's rules make an item change goes in its list
(`CLAUDE.md` → "Rules"): a new tool's row in `lib/tools.mjs` and its test; a settings key's
four places; `README.md` where the item changes what it tells people (a command, a flag, a
setting, what the plugin does). Write them to a file in the scratchpad with the Write tool:

```json
[{ "id": "1", "slug": "profile-json-flag", "files": ["plugins/session-retro/…"], "after": [] }]
```

The slug says what the item does, in kebab-case: the first item's slug names its lane and
the lane's worktree. Then:

```
node plugins/session-retro/tests/lanes.mjs <file>
```

It prints the lanes in landing order: each lane's items in the order they are built, and
who builds it.

## Step 3: The checkpoint

The owner's one approval, before anything is built. Show:

- each item, one line on what will change, numbered as in step 1 (for a planned
  description, also one line on why);
- the lanes as `lanes.mjs` printed them: landing order, who builds each;
- the items held back as waiting, with what each waits on.

Then one question (`AskUserQuestion`): **Build** (recommended) or **Adjust**. On Adjust,
the owner's note (an item to drop, change or add, a file list to correct) is applied, step 2
run again, and the checkpoint shown again. The lanes follow from the items and their files:
they change only when those do. Nothing is built before Build.

## Step 4: The agents' lanes

For each lane an agent builds, start a background `general-purpose` agent with
`isolation: "worktree"`, all of them in one message, before this session changes anything.
Its prompt is the lane's brief, self-contained: its reader has not seen this conversation,
so there is no "as discussed", and every reason is restated.

```
You are building one lane of changes to the session-retro plugin, in the git worktree you
were started in. Never leave it, and never touch the main tree or another worktree.

Before anything: `git rev-parse HEAD` must print <the session's commit> (your branch starts
there); if it prints anything else, stop and say so. Run `npm ci` in `plugins/session-retro/`.
Read `CLAUDE.md`.

Build the items below in order, one commit per item, each following
`.claude/commands/commit.md` (read it): its steps 1 to 3 and 5. Its step 4 (the fresh
reader of README.md) is left to the session that lands this lane: say in your report
whether README.md changed. Run git as plain, separate commands; write each commit message
with the Write tool to a file in your scratchpad directory and commit with `git commit -F`.
Where commit.md or the work says to ask the owner, do not guess: stop, and end with the
question, the options and your recommendation. Do not land, merge, push or remove the
worktree.

End with: the commits (hashes and subjects), the tests' result, whether README.md changed,
anything left undone, anything you found that the brief did not foresee, and anything you
would propose doing next (the session judges it; do not do it).

## Items
### <id>. <title>
- The change: what is built, in the plugin's terms, precise enough that no choice is left.
- Why: the problem it solves, with what was measured or found.
- Ruled out: each alternative this session rejected, and why.
- Files: each file to change or create, and what changes in it.
- Done when: the test, the command's output, or the check that shows it works.

## Not in this lane
The other lanes' items, one line each: leave their files alone.
```

Note each agent's name and lane. Every rule the brief relies on is named where it lives,
not copied.

## Step 5: This session's lane

Enter a worktree named for the lane (`EnterWorktree`), run `npm ci` in
`plugins/session-retro/`, and build its items in order, one commit per item, each through
`/commit` (Skill tool). An agent's completion notice may arrive meanwhile: finish the item
in hand, then see to it (step 6).

If the session's lane has no items (every lane is an agent's), skip to step 6 and wait for
the agents' notices; never set a timer to wait.

## Step 6: Landing, one lane at a time

A lane is landed once it is built: this session's when its last item is committed, an
agent's when its notice arrives. When several are ready, they land in the order `lanes.mjs`
printed. Never two at a time.

**An agent's lane** is first checked here:

1. Its result says where its worktree is (`git worktree list` names it otherwise). An agent
   that stopped on a question: ask the owner, and send the answer to the same agent
   (`SendMessage`); it goes on with its context, and its lane lands when its next notice
   says it is done.
2. Enter its worktree (`EnterWorktree` with its path; where it refuses the path, stop and
   report the lane's branch and worktree, for the owner to land) and read the lane's diff
   (`git diff <the session's branch>...HEAD`) against its brief. Whatever falls short of the brief, or goes
   beyond it, is fixed here, in its worktree, as one more commit through `/commit`.
3. Where the lane changed `README.md`, run `/commit`'s step 4 (the fresh reader) on it: the
   agent could not. Its fixes are one more commit through `/commit`.

**Then `/land`** (Skill tool), in the lane's worktree. It rebases onto the session's
branch, which now holds the lanes landed before; runs the tests and the leak check on the
combined text; fast-forwards the session's branch; removes the worktree; and leaves this
session in the main tree. A stop in `/land` stops this command: report what has landed and
what has not.

After each landing, while this session's own lane is not finished, enter its worktree again
(`EnterWorktree` with its path) and go on with it. Go on until every lane has landed.

## Step 7: The pull request

With every lane landed, run `/land` (Skill tool) once more, in the main tree. It brings the
session's branch up to date with `main`, runs the tests and the leak check on the whole
change, pushes the branch, and opens its pull request or updates the one open. A stop there
(a conflict, a red test, the leak check without its word list) is reported with the lanes
already on the session's branch.

## Step 8: Report

The pull request, by its link, first. Then a short table: each lane, its items, who built
it, its commits on the session's branch. Then the items
held back as waiting, each with what it waits on and the `/implement` that builds it once
that is in; and anything an agent found that the brief did not foresee. The merge is the
owner's.

Then the follow-ups: this session's, those of every commit and landing in the run, and
whatever the agents found that would be done next, judged here, together, by `/commit`'s
step 6 (one fresh agent, its bar): the kept ones offered to do now, the dropped ones one
line each with the reason.
