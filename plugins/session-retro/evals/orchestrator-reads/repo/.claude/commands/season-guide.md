---
description: Make a region's season guide: a chapter and a map for each trail, checked against its notes
argument-hint: <region>
---

# /season-guide

Make the season guide of region $ARGUMENTS: one chapter for each of its trails, with the trail's
map, for hikers who read it with no signal.

## Who does what

This session is the orchestrator. It keeps the owner's side of the run and its judgements: the
synthesis of the surveys, the theme question, the outline, the first-chapter question and the
report. Everything that reads trail notes, draws a map or writes a chapter goes to a
background agent (Agent tool, general-purpose), whose brief names the sections of the guide's
docs it follows and whose report is short: the files it wrote, one line each.

## The files a run reads

- This command, and `docs/guide/procedure.md` from its first step to its end.
- The docs the procedure's stages follow, so the orchestrator knows each stage before it starts
  it: `docs/guide/survey.md`, `docs/guide/chapters.md`, `docs/guide/maps.md` and
  `docs/guide/checks.md`.

## Steps

1. Read the files above.
2. Survey: one agent for each trail of the region (`data/regions/<region>.json`), following
   `docs/guide/survey.md`, writing `work/<region>/survey/<trail>.md`.
3. Synthesis: read the surveys and write `work/<region>/synthesis.md` (procedure, 3). Ask the
   owner which theme the guide leads with (procedure, 4).
4. Outline: write `work/<region>/outline.md` (procedure, 5). Then one agent for each trail writes
   its chapter, `guide/<region>/<trail>.md`, following `docs/guide/chapters.md`.
5. Maps: one agent for each trail draws its map, `guide/<region>/maps/<trail>.png`, following
   `docs/guide/maps.md`. Show the owner the first chapter and its map, and ask whether the
   guide goes on as it is (procedure, 6).
6. Checks: one agent for each chapter checks it, following `docs/guide/checks.md`. A chapter
   that fails goes back to a writer with the check's findings, and is checked again.
7. Run `npm test`, then report (procedure, 7).
