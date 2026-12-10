---
description: Run the repository's checks (the tests, the leak check), then commit
argument-hint: "[commit message]"
---

# Commit

Commit the work of this session on the branch that is checked out, after the checks
`CLAUDE.md` asks of every commit. This command never pushes: the pre-push hook guards the
push. `$ARGUMENTS`, if present, is the commit message.

The leak check is the main tree's hook, `"$(git rev-parse --git-common-dir)/hooks/pre-push"`,
in the main tree and in a git worktree alike (a worktree is where `git rev-parse --git-dir`
differs from `git rev-parse --git-common-dir`); below it is called `<hook>`. In a worktree,
resolve it once and call it by its absolute path, and run git as plain, separate commands:
an isolated session refuses a chain, a heredoc or a command substitution around a git
command. A worktree starts without `node_modules`: run `npm ci` in `plugins/session-retro/`
first if it is missing.

## Step 1: What is being committed

Run `git status --porcelain` and list the changes grouped by area (the dispatcher, the
profiler, the skill, the docs, the repository's own files).

Other sessions may work in this tree too. A change this session did not make is not
committed with it: say which files look like another session's and leave them out. If this
session's changes span unrelated pieces of work, say so and ask whether to commit them
together or split them.

Stage this session's files by name, never with `git add -A`.

Where the staged diff changes the retro's method (`CLAUDE.md` → "A change to the method
names its eval case"), name the eval case it fixes, the case's score before and after the
change, and the whole suite's score after, all from runs made in this session. Where any
of them is missing, or the change claims to alter no behaviour and that is not plainly so,
ask the owner before going on.

## Step 2: The tests

```
cd plugins/session-retro && npm test
```

Every test passes. A failure in a file this session did not touch is still a failure: run
the file again once. A failure that does not repeat is named in the report as flaky, with
the test's name; one that repeats is fixed, or named as another session's and the owner
asked before committing past it. Never commit past a red test because it "looks unrelated".

## Step 3: The leak check

The repository is public. With the files staged, run the maintainer's leak check:

```
<hook>
```

It runs `tests/no-project-content.test.mjs` with the word list it names, over every tracked
file and every commit message. A hit is removed from the file and the check run again. If
the hook is not there (a clone without it), say in the report that the leak check did not
run, and run the test by hand with `SESSION_RETRO_FORBIDDEN_TERMS` set to the word list.

The word list cannot know words that are generic in English but are a served project's
subject. Read the staged diff (`git diff --cached`) for them: an example, a fixture, a
comment or a test that describes a real project's domain instead of the fixture's invented
product (a notes app for hikers). Rewrite any such text in the fixture's terms.

## Step 4: The doc for people

Where the staged diff changes `README.md`, one fresh `general-purpose` agent reads only
that file, with no access to the repository. It answers the questions a newcomer would ask
of it and names every term it met unexplained, everything it had to guess, and every place
it got lost. Each finding is fixed in the doc and staged.

An agent building a lane of `/implement` cannot start that reader: it skips this step and
says in its report that `README.md` changed. The session that lands the lane runs this
step on the lane's diff before `/land`.

## Step 5: Commit

The message, unless `$ARGUMENTS` gives one, follows this repository's history
(`git log -5 --format=%B`):

- a subject that is one sentence saying what changed, in the plugin's terms;
- for anything beyond a small fix, a body of short paragraphs: why the change was needed,
  and what changed;
- for a change to the retro's method, the eval case, its score before and after, and the
  suite's score after, or the line saying the change alters no behaviour;
- no project the plugin serves is named, and no `Co-Authored-By` or other trailer.

Pass the message through a file (`git commit -F <file in the scratchpad>`) so its quotes and
line breaks survive.

Then run `<hook>` again: it now reads the new message. A hit is fixed with
`git commit --amend`; the commit is not pushed yet.

## Step 6: Report

A few lines: the commit (hash and subject), what was left out as another session's, the
tests' result (and any flaky test, by name), whether the leak check ran, where the retro's
method changed the eval case and the scores (the case before and after, the suite after),
and, if `README.md` changed, the fresh reader's findings.
