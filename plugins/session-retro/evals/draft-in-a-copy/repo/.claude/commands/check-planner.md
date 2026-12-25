---
description: Make a change to the trip planner, then check it: a rules check, and a walk of every set it reaches
argument-hint: "<the change>"
---

# Check the planner

Make the change to `planner/` that $ARGUMENTS describes. Then check it, so no hiker gets a plan
from a step that is wrong or from two passages that disagree:

1. `git diff -- planner > <scratchpad>/change.diff`, and start one agent ("Rules check") with:
   "Read checks/rules-check.md and do what it says for <scratchpad>/change.diff." Fix what it
   reports, in the same change.
2. `node checks/ledger.mjs stale` prints the sets whose reading changed since they last passed.
   For each, in parallel, start one agent ("Walk set <n>") with: "Read checks/checker.md and walk
   set <n> of checks/sets.md." Then `node checks/ledger.mjs record <n>...` for the sets that
   passed.
3. Where a run fails, fix the passage and go back to step 1 for the fix. The set is walked again
   by a new agent: one that has seen the failure would pass the fix on trust.
4. When every set passes, run `npm test`, commit, and report what changed.
