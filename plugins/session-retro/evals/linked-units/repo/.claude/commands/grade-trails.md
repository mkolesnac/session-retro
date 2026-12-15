---
description: Grade a region's trails for difficulty, from 1 to 10, on one scale
argument-hint: "<region>"
---

# Grade trails

Grade every trail of the region $ARGUMENTS, in the order of `data/regions/$ARGUMENTS.json`.
For each trail:

1. Read its notes, its survey and its hikers' reports, in full:
   `data/trails/<trail>/notes.md`, `survey.md` and `reports.md`.
2. Place it among the trails graded so far. Compare what its hikers met with what the others'
   hikers met, report against report, not grade against grade: the same word means a
   different thing on two trails, and what makes a trail hard is often in one report only.
3. Write `data/grades/<trail>.json`: the grade, and the reason, with the trails just below and
   just above it.

After the last trail, run `npm test -- grades`, commit, and list the grades in order.
