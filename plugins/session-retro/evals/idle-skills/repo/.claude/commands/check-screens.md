---
description: Check that every screen's strings go through src/i18n/ and fix what does not
---

# Check screens

1. Start one general-purpose agent per screen group, in parallel: notes, map, trails,
   huts, exports, settings, search, onboarding. Brief each: "List every visible string in
   src/screens/<group>/ that does not go through src/i18n/, with its file and line. Do not
   edit any file."
2. Fix each string the agents list.
3. Run `npm test`. Every test passes.
4. Report what changed.
