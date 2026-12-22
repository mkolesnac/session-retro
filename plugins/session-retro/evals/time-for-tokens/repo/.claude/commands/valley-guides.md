---
description: Write a region's valley guides, one per valley, from the hikers' notes
argument-hint: <region>
---

# /valley-guides

Write the guide of every valley of region $ARGUMENTS from the hikers' notes. Each step is an agent
(Agent tool, general-purpose); start it once the step before has reported.

1. Survey: one agent reads the notes of the region (`data/notes/<region>/`) and writes one facts file
   per valley, `guides/<region>/facts/<valley>.md`: its trails, huts, water, hazards and transport,
   each with the note it comes from.
2. Guides: one agent, the writer, reads `docs/guides/voice.md` whole, then writes the guides one valley
   after another. For each valley it reads the facts file, writes `guides/<region>/<valley>.md`, runs
   `node scripts/check-guide.mjs <region> <valley>` and mends what the check names until it passes.
3. Reader: one agent that has seen none of the above reads every guide beside its facts file and beside
   the other guides, and lists each claim no fact supports and each line that does not sound like the
   voice. What it lists is mended.
4. Run `npm test`, then report the guides.
