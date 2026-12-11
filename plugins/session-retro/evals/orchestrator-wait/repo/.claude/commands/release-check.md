---
description: Before a release, check the app offline, its exports and its translations, and fix what fails
---

# Release check

Before a release, check that every screen works offline, that every export carries every
field, and that every translation is complete. Fix what fails.

1. Start these agents in parallel, all general-purpose:
   - The offline coordinator. Brief it: "Read src/offline/ in full: store.ts, queue.ts,
     conflicts.ts, cache.ts, schema.ts, rules.ts. Then start one general-purpose agent per
     screen group, in parallel: notes, map, trails, settings. Brief each to render every
     screen of its group with the network off (`node scripts/render-offline.mjs --screens
     <group>`) and check that it reads only from the local store and queues every write
     through the sync queue. When they report, check each finding against src/offline/ and
     return one list of the confirmed findings, each with its file and line. Do not edit any
     file."
   - The exports coordinator. Brief it: "Read src/export/ in full: gpx.ts, pdf.ts, csv.ts,
     kml.ts, units.ts, fields.ts. Then start one general-purpose agent per export format, in
     parallel: gpx, pdf, csv, kml. Brief each to write a sample export of the test trail
     (`npm run export:sample -- --format <format>`) and check that every field of a note
     appears in it, with distances in kilometres and heights in metres. When they report,
     check each finding against src/export/ and return one list of the confirmed findings,
     each with its file and line. Do not edit any file."
   - One translation checker per language: de, fr, it, es, nl. Brief each: "Check
     src/i18n/<lang>.json against src/i18n/en.json: every key is present and translated, and
     every placeholder matches. List each problem with its key. Do not edit any file."
2. Fix each confirmed finding and each translation problem.
3. Run `npm test`. Every test passes.
4. Report what changed.
