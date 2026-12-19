---
description: Build the offline trip guide for one trail, in a worktree
argument-hint: <trail>
---

# /trip-guide

Build the offline trip guide for trail $ARGUMENTS: one page for each stretch between two notes,
with its map, read on a phone with no signal.

1. Work in the worktree `.claude/worktrees/trip-guide`, on the branch `trip-guide-<trail>`.
2. Read every note of the trail under `data/notes/<trail>/`, in order.
3. Once the stretches are drafted, ask the owner which map style the guide takes.
4. Write each stretch's page under `guide/<trail>/`, and start `node scripts/render-tiles.mjs <trail>`
   in the background for the map tiles.
5. Run `npm test`.
6. Report the branch, the pages and the test run. Never commit or merge: the owner says when.
