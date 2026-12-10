---
description: Bring this worktree's branch onto main (rebase, the tests and the leak check on the combined text, a fast-forward) and remove the worktree
argument-hint: "[commit message for uncommitted work]"
---

# Land this worktree

Sessions that work in parallel each work in a git worktree of their own, so one session's
half-done edits never reach another's tests or commits (`CLAUDE.md` → "Parallel
sessions"). The main tree only receives what lands. This command brings the worktree's
branch onto `main`: this branch's change on top of everything landed before it, checked
once more on that combined text. It never pushes.

**This command is terminal**: it ends with the branch on `main` and the worktree removed.
Do not run it while follow-up work on this branch is still open.

## Step 0: Where this is

```
git rev-parse --git-dir --git-common-dir --abbrev-ref HEAD
```

Where the first two are the same, this session is in the main tree, not a worktree: stop
and say so. There is nothing to land; `/commit` commits here. Otherwise note the branch, the
worktree's root (`git rev-parse --show-toplevel`) and the main tree (the first `worktree`
line of `git worktree list --porcelain`). The leak check is
`"$(git rev-parse --git-common-dir)/hooks/pre-push"`, the hook the main tree keeps: resolve
it once and call it by its absolute path (`<hook>` below).

A session isolated in a worktree runs git as plain, separate commands: a chain, a heredoc
or a command substitution around a git command is refused. A commit message is written to a
file in the scratchpad with the Write tool and given to `git commit -F`.

If `plugins/session-retro/node_modules` is missing, run `npm ci` in
`plugins/session-retro/`.

## Step 1: Commit what is uncommitted

If `git status --porcelain` lists anything, run `/commit` (Skill tool) with `$ARGUMENTS` as
its message, if given; the owner never has to run it first. Where it asks the owner
something (work to split, a red test), its question is answered before landing goes on.

Then `git status --porcelain` again. If it still lists anything (a file `/commit` left out,
a commit the owner declined), stop and name the files: a rebase refuses a tree with
uncommitted changes, and landing without them would leave them behind in a worktree about to
be removed. Ask whether to commit them; nothing is discarded unless the owner says so.

## Step 2: Rebase onto main

```
git rebase main
```

`main` is the local branch every worktree shares, so it holds whatever another session
landed. A conflict is almost always another session's edit to a file this branch also
changed: read both sides before choosing, never take one side wholesale, and where the
right merge is not clear, stop and ask. `package-lock.json` in conflict is not merged by
hand: take `main`'s side, run `npm install` in `plugins/session-retro/`, and stage the
result. Stage what was resolved and `git rebase --continue`.

## Step 3: The tests and the leak check, on the combined text

```
cd plugins/session-retro && npm test
```

Every test passes, as in `/commit` step 2. A failure here that the branch's own commits did
not have comes from how this branch meets what landed before it: it is fixed here, before
anything lands. Then run `<hook>`.

Where step 2 or this step changed anything, commit it after `/commit`'s steps 2 to 4 (the
tests, the leak check, the doc for people), as one commit whose message says what the
combined text needed and why. Run `<hook>` once more: it reads the new message.

## Step 4: Onto main

If `main` moved while this ran (`git merge-base --is-ancestor main HEAD` fails), go back to
step 2.

`main` is checked out in the main tree, and a session isolated in a worktree may not run git
there. So leave the worktree first, keeping it: `ExitWorktree` with `keep`, which takes the
session back to the main tree. Then, in the main tree:

```
git merge --ff-only <branch>
```

- **Refused because `main` moved** in the moment between the check and the merge: enter the
  worktree again (`EnterWorktree` with its path) and go back to step 2.
- **Refused because the main tree holds uncommitted changes to files this branch changed:**
  stop and name the files. They are another session's work, and are never stashed, reset or
  overwritten here; the worktree stays for the owner to land once they are committed.

Uncommitted changes in the main tree to other files stay as they were.

Where the session cannot leave the worktree (it was started inside it, with
`claude --worktree`, and `ExitWorktree` does nothing), stop here and give the owner the
lines to run from the main tree: the merge above, then step 5's two commands.

## Step 5: Remove the worktree

From the main tree:

```
git worktree remove <worktree root>
git branch -d <branch>
```

`git branch -d` refuses a branch that is not on `main`: that is a stop, never a reason for
`-D`.

## Step 6: Report

A few lines: the commits landed (hashes and subjects), any conflict and how it was
resolved, the tests' result, whether the leak check ran, what the combined text needed,
and whether the worktree was removed. `main` is not pushed.

Then the follow-ups: anything this session would propose doing next, judged first by
`/commit`'s step 6 (one fresh agent, its bar): the kept ones offered to do now, on `main` or
in a new worktree, and the dropped ones one line each with the reason. Inside `/implement`,
they are left to its report.
