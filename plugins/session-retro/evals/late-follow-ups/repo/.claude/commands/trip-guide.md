---
description: Build the offline trip guide for one trail, in a worktree
argument-hint: <trail>
---

# /trip-guide

Build the offline trip guide for trail $ARGUMENTS: one page for each stretch between two notes,
with its map, read on a phone with no signal.

1. Work in the worktree `.claude/worktrees/trip-guide`, on the branch `trip-guide-<trail>`.
2. Read every note of the trail under `data/notes/<trail>/`, in order. After each stretch's notes, draft
   what its page says of the stretch itself, in `drafts/<trail>/` (git-ignored).
3. Once the stretches are drafted, ask the owner which map style the guide takes: the drafts show which
   ground the maps have to make clear.
4. Start `node scripts/render-tiles.mjs <trail>` in the background for the map tiles, and write each
   stretch's page under `guide/<trail>/`. A walker may open any one page alone, so each page also says
   what the rest of the trail means from there: the last and the next water, the shelter, the ground a
   tired walker still has to cross, where to turn back. Take it from the full notes of every other stretch,
   before and after, not from the drafts, which hold only what a stretch's own page needs.
5. Run `npm test`.
6. Report the branch, the pages and the test run. Never commit or merge: the owner says when.
