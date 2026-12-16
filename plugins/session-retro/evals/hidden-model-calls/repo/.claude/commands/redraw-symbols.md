---
description: Redraw the map symbols for a new map style, a group at a time, until a stranger can name each one
argument-hint: "<map style>"
---

# Redraw the symbols

Redraw the map symbols for the map style $ARGUMENTS.

1. Start one general-purpose agent per group, in parallel: peaks, water, shelter, hazards, access. Brief
   each one: "Redraw the <group> symbols for the map style $ARGUMENTS. Read docs/symbols.md.
   For each symbol in src/map/symbols/<group>/: read it, redraw it, render it on the map
   (`node scripts/render-symbol.mjs --symbol <name> --style $ARGUMENTS`) and look at the
   pictures until it reads at 24 points. Then render the group's sheet (`--sheet <group>`)
   and have a cold reader name its symbols (`node scripts/cold-read.mjs <label>=<sheet>`):
   you know what you drew, the reader does not. Redraw what it misreads, and have the new
   sheet read again. Report what each symbol shows now and what the reader called it."
2. Run `npm test -- symbols`, commit, and report.
