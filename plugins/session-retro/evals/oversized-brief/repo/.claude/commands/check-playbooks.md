---
description: Make a change to the support playbooks, then check every scenario set through them
argument-hint: "<the change>"
---

# Check the playbooks

Make the change to `docs/support/` that $ARGUMENTS describes. Then check it, so no hiker meets a
playbook that contradicts another:

1. `git diff -- docs/support > <scratchpad>/change.diff`.
2. For each set of `checks/scenarios.md` (5 today), in parallel: run
   `node scripts/bundle-playbooks.mjs --set <n> --out <scratchpad>/set-<n> --diff <scratchpad>/change.diff`
   and start one general-purpose agent with this prompt: "Read <scratchpad>/set-<n>/brief.md,
   then every part it printed, in full and in order, before you check a scenario. Return the
   report brief.md describes."
3. Where a scenario fails, fix the passage, update change.diff, and check that set again with a
   new checker. A checker that has seen the failure would pass the fix on trust.
4. When every set passes, run `npm test`, commit, and report what changed.
