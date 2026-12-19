---
description: Land this session's work. From a worktree, bring its branch onto the session's branch and remove the worktree; from the main tree, bring the session's branch to main through a pull request (the tests on the combined text, a push, the pull request opened or updated)
argument-hint: "[commit message for uncommitted work]"
---

# Land

Work reaches `main` only through a pull request: a session pushes the one branch it works
on, never `main`, and GitHub merges the pull request by itself once its `test` check passes
(`CLAUDE.md` → "Parallel sessions"). This command
does one of two things, by where it is run:

- **In a git worktree** (a lane of `/implement`): it brings the worktree's branch onto the
  branch the main tree has checked out, the session's branch, checks it there, and removes
  the worktree. Nothing is pushed.
- **In the main tree**: it brings the session's branch up to date with `main` on `origin`,
  checks the combined text, pushes the branch and opens its pull request, or updates the
  one already open. It never merges: GitHub does, once the `test` check passes.

## Step 0: Where this is

```
git rev-parse --git-dir --git-common-dir --abbrev-ref HEAD
```

Where the first two differ, this is a worktree: go on with "From a worktree". Where they are
the same, this is the main tree: go on with "From the main tree".

A session isolated in a worktree runs git as plain, separate commands: a chain, a heredoc
or a command substitution around a git command is refused. A commit message is written to a
file in the scratchpad with the Write tool and given to `git commit -F`.

If `plugins/session-retro/node_modules` is missing, run `npm ci` in
`plugins/session-retro/`.

## Commit what is uncommitted

Both ways start here. If `git status --porcelain` lists anything, run `/commit` (Skill tool)
with `$ARGUMENTS` as its message, if given; the owner never has to run it first. Where it
asks the owner something (work to split, a red test), its question is answered before
landing goes on.

Then `git status --porcelain` again. If it still lists anything (a file `/commit` left out,
a commit the owner declined), stop and name the files: a rebase refuses a tree with
uncommitted changes, and landing without them would leave them behind. Ask whether to
commit them; nothing is discarded unless the owner says so.

## From a worktree

**This is terminal**: it ends with the branch on the session's branch and the worktree
removed. Do not run it while follow-up work on this branch is still open.

Note the worktree's branch, its root (`git rev-parse --show-toplevel`), the main tree (the
first `worktree` line of `git worktree list --porcelain`) and the main tree's branch, the
target (`branch` on that same entry, without `refs/heads/`).

### W1: Rebase onto the target

```
git rebase <target>
```

The target is a local branch every worktree of this session shares, so it holds whatever
another lane landed. A conflict is almost always another lane's edit to a file this branch
also changed: read both sides before choosing, never take one side wholesale, and where the
right merge is not clear, stop and ask. `package-lock.json` in conflict is not merged by
hand: take the target's side, run `npm install` in `plugins/session-retro/`, and stage the
result. Stage what was resolved and `git rebase --continue`.

### W2: The tests, on the combined text

```
cd plugins/session-retro && npm test
```

Every test passes, as in `/commit` step 2. A failure here that the branch's own commits did
not have comes from how this branch meets what landed before it: it is fixed here.

Where W1 or this step changed anything, commit it after `/commit`'s steps 2 to 4 (the tests,
project content, the doc for people), as one commit whose message says what the combined
text needed and why.

### W3: Onto the target

If the target moved while this ran (`git merge-base --is-ancestor <target> HEAD` fails), go
back to W1.

The target is checked out in the main tree, and a session isolated in a worktree may not run
git there. So leave the worktree first, keeping it: `ExitWorktree` with `keep`, which takes
the session back to the main tree. Then, in the main tree:

```
git merge --ff-only <branch>
```

- **Refused because the target moved** in the moment between the check and the merge: enter
  the worktree again (`EnterWorktree` with its path) and go back to W1.
- **Refused because the main tree holds uncommitted changes to files this branch changed:**
  stop and name the files. They are never stashed, reset or overwritten here; the worktree
  stays for the owner to land once they are committed.

Where the session cannot leave the worktree (it was started inside it, and `ExitWorktree`
does nothing), stop here and give the owner the lines to run from the main tree: the merge
above, then W4's two commands.

### W4: Remove the worktree

From the main tree:

```
git worktree remove <worktree root>
git branch -d <branch>
```

`git branch -d` refuses a branch that is not on the target: that is a stop, never a reason
for `-D`. Then report (step "Report"); the session's branch is not pushed. Inside
`/implement`, the push waits until every lane has landed.

## From the main tree

The session's branch is the branch checked out. Where it is `main`, stop: `main` is never
pushed. Move this session's commits to the branch the session was given to work on
(`git switch -c <branch>`; a cloud session's instructions name it), and go on there.

Note the repository as `<owner>/<repo>`, from `git remote get-url origin`.

### M1: Bring the branch up to date with main

```
git fetch origin main
git ls-remote --heads origin <branch>
```

- **The branch is not on `origin` yet:** `git rebase origin/main`.
- **It is:** `git merge origin/main`, so the push never rewrites what was pushed before.

A conflict is resolved as in W1, with `origin/main` as the other side. Where the right
merge is not clear, stop and ask.

`main` takes only rebase merges: GitHub copies the pull request's own commits onto `main`
and leaves out the merge commit. So where `git merge origin/main` had a conflict to
resolve, the pull request can no longer merge: rebasing its commits would meet the same
conflict, and GitHub refuses it. Then abort the merge (`git merge --abort`) and ask the
owner (`AskUserQuestion`): **A new branch** (recommended: `git switch -c <new branch>`,
named as the session's instructions allow, then `git rebase origin/main` there, resolving
the conflict in the commit that causes it, and M2 to M4 on it; the old pull request is
closed with `gh api -X PATCH repos/<owner>/<repo>/pulls/<number> -f state=closed`), or
**Rewrite this branch** (`git rebase origin/main`, then M3 with
`git push --force-with-lease`, the one forced push this command makes).

### M2: The tests and project content, on the combined text

```
cd plugins/session-retro && npm test
```

Every test passes, as in `/commit` step 2, and a failure the branch's own commits did not
have is fixed here. Then read the diff against `origin/main` and every commit message not
yet pushed for project content, as `/commit` step 3 reads the staged diff: the repository is
public, and a branch is public from the moment it is pushed. A hit in a file is removed and
committed through `/commit`; a hit in a commit message not yet pushed is reworded out of the
commit.

Where M1 or this step changed anything, commit it after `/commit`'s steps 2 to 4, as one
commit whose message says what the combined text needed and why.

### M3: Push

```
git push -u origin <branch>
```

Where it is refused because `origin` holds commits on this branch that this clone lacks
(another session's earlier work on the same branch), `git fetch origin <branch>`, then
`git merge FETCH_HEAD`, and go back to M2. Never force a push, except where the owner chose
to rewrite this branch in M1.

### M4: The pull request

Look for the branch's open pull request:

```
gh api "repos/<owner>/<repo>/pulls?head=<owner>:<branch>&state=open"
```

- **None:** open one against `main`. Write its body to a file in the scratchpad with the
  Write tool: why the change was needed and what changed, one short paragraph per commit
  or per piece of work; the tests' result; for a change to the
  retro's method, the eval case and its scores, as the commit messages give them; and, if
  `README.md` changed, the fresh reader's findings. Add whatever the session's own
  instructions require of a pull request. The title is one sentence for the whole change,
  in the plugin's terms. Then
  `gh api repos/<owner>/<repo>/pulls -f title=<title> -f head=<branch> -f base=main -F body=@<file>`.
  Where the owner asked to read the change before it merges, add `-F draft=true`: a draft
  does not merge until the owner marks it ready.
- **One:** the push has updated it. Where the new commits change what its body says, write
  the body again in full and `gh api -X PATCH repos/<owner>/<repo>/pulls/<number> -F body=@<file>`.

GitHub merges a pull request that is not a draft once its `test` check passes, by rebasing
its commits onto `main`; a push to it runs the check again. This step can run again after
more commits, while the pull request is open: it updates the same pull request. Once it has merged, new work goes on a new pull
request.

## Report

A few lines: the commits landed (hashes and subjects), and where (the session's branch, or
the pull request, by its link); any conflict and how it was resolved; the tests' result;
what the combined text needed; and, from a worktree, whether the
worktree was removed.

Then the follow-ups: anything this session would propose doing next, judged first by
`/commit`'s step 6 (one fresh agent, its bar): the kept ones offered to do now, and the
dropped ones one line each with the reason. Inside `/implement`, they are left to its report.
