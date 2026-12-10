---
description: Check the closures importer against a new version of the park service's feed, and update it
argument-hint: "<feed version, such as v3>"
---

# Check the feed

The park service publishes its trail closures feed specification at
https://parks.example.org/developers/closures-feed/$ARGUMENTS. Check the closures importer
against it and update the importer to match.

1. Start one general-purpose agent per part of the importer, in parallel: the parser
   (src/import/closures/parser.ts), the mapper (src/import/closures/mapper.ts) and the
   alerts (src/import/closures/alerts.ts). Brief each one: "Fetch the specification at
   https://parks.example.org/developers/closures-feed/$ARGUMENTS and compare it with the
   importer's <part> in <file>. List every field the <part> reads, writes or checks that
   the new specification changes, renames or removes, with the line. Do not edit any file."
2. Apply the changes the agents report, part by part.
3. Run `npm test -- closures`. Every test passes.
4. Report what changed.
