---
description: Run the repository's checks (the tests, the leak check), then commit
argument-hint: "[commit message]"
---

# Commit

Commit the work of this session on the branch that is checked out, after the checks
`CLAUDE.md` asks of every commit. This command never pushes: `/land` pushes, after the leak
check has passed on what it pushes. `$ARGUMENTS`, if present, is the commit message.

The leak check is `npm run leak-check` in `plugins/session-retro/`, in the main tree and in
a git worktree alike (a worktree is where `git rev-parse --git-dir` differs from
`git rev-parse --git-common-dir`). It reads the maintainer's word list from the environment
(`SESSION_RETRO_FORBIDDEN_TERMS_LIST`, which the cloud environment sets, or
`SESSION_RETRO_FORBIDDEN_TERMS`, a file's path) and fails where neither is set. In a
worktree, run git as plain, separate commands: an isolated session refuses a chain, a
heredoc or a command substitution around a git command. A fresh clone and a worktree start
without `node_modules`: run `npm ci` in `plugins/session-retro/` first if it is missing.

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
cd plugins/session-retro && npm run leak-check
```

It runs `tests/no-project-content.test.mjs` with the word list, over every tracked file
and every commit message. A hit is removed from the file and the check run again. Where it
fails only because the word list is not set, say in the report that the leak check did not
run: the commit goes on, and `/land` stops before any push until it runs.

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

Then run the leak check again: it now reads the new message. A hit is fixed with
`git commit --amend`; the commit is not pushed yet.

## Step 6: The follow-ups

A follow-up is anything this session would propose doing next: something noticed while
making the change, a gap the change leaves, a finding of step 4's reader that was not a
fix. It is done in this session, while the problem is in hand, or not at all: nothing is
saved for later. The session that proposed a follow-up is a poor judge of it, so when there
is any, one fresh `general-purpose` agent judges them before the report. It is given the
list (each item as proposed, with the passage or file it concerns), the commit's diff and
this step's bar; it reads and searches the repository to answer, and changes no file.
Inside `/implement`, the follow-ups are not judged per commit: they are collected and
judged once, together, in its report.

An item is kept only if it passes every test:

1. **Not already there.** Search `CLAUDE.md`, `README.md`, `.claude/commands/` and the
   plugin's `skills/`, `docs/`, `lib/`, `tools/`, `tests/` and `evals/` for the handles the
   item implies: a heading, a rule's wording, a tool, test or case name. A passage, check
   or tool that already does it is a drop, cited `path:line`. Assume it exists until a
   search comes up empty.
2. **Something goes wrong without it.** Name what. For the retro's method, the eval case
   it would fix: an existing case it fails, or a new case whose fixture, in the notes
   app's terms, would reproduce the failure (`CLAUDE.md` → "A change to the method names
   its eval case"). The case is named, not run: a run is paid. For the dispatcher, a tool,
   a test or one of these commands, the input or the situation, and what it gets wrong or
   lets through there.
3. **Someone would notice.** A project's owner gets a different retro (a finding it
   missed, a proposal fairer, a wrong one fewer, a question fewer), or the maintainer gets
   a check that catches what slipped through. A tidier passage is not enough.
4. **No new question for the owner** that the code, the repository or the transcripts
   could answer (`CLAUDE.md` → "The owner runs skills, Claude runs commands").
5. **Any project.** It holds for any project the plugin serves, not only for the one that
   prompted it (`CLAUDE.md` → "No project content in the plugin").
6. **Worth its words.** What it adds to text the retro reads on every run (the skill and
   the docs it reads), and the eval runs it would need, cost less than what it fixes.

A strong pass never offsets a fail, and when torn the agent drops. An item may be reshaped
into a narrower one that passes; a reshape that only names its limit is a drop. The agent
returns one verdict per item (keep or drop, the test failed, and the evidence: a
`path:line`, or the handles it searched) and no item of its own. Everything dropped is a
normal outcome.

Step 7 offers the kept items, to do now, and names each dropped one in a line with its
reason, for the owner to bring back. A kept item the owner takes is its own commit (or,
several at once, `/implement`); its follow-ups are judged here in turn.

## Step 7: Report

A few lines: the commit (hash and subject), what was left out as another session's, the
tests' result (and any flaky test, by name), whether the leak check ran, where the retro's
method changed the eval case and the scores (the case before and after, the suite after),
and, if `README.md` changed, the fresh reader's findings. Then the follow-ups as step 6
judged them: the kept ones, offered to do now, and the dropped ones, one line each with
the reason.
