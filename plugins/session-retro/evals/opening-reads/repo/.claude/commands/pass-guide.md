---
description: Write the guide to a mountain pass from the hikers' notes
argument-hint: <pass>
---

# /pass-guide

Write the guide to the pass $ARGUMENTS, `guides/passes/<pass>.md`, from the hikers' notes. This session does all of it.

1. Read the rule pages, one after another, in this order, each whole:
   - `docs/pass-guide/voice.md`
   - `docs/pass-guide/numbers.md`
   - `docs/pass-guide/names.md`
   - `docs/pass-guide/sources.md`
   - `docs/pass-guide/months.md`
   - `docs/pass-guide/warnings.md`
   - `docs/pass-guide/water.md`
   - `docs/pass-guide/shelter.md`
   - `docs/pass-guide/transport.md`
   - `docs/pass-guide/turning-back.md`
   - `docs/pass-guide/links.md`
   - `docs/pass-guide/length.md`
   - `docs/pass-guide/layout.md`
   - `docs/pass-guide/reading-aloud.md`
   Every rule holds for every part of the page, so all of them are read before the first line is written.
2. Read the notes of the pass, `data/notes/passes/<pass>.txt`.
3. Write the page, part by part: the opening, the way up, the pass, the way down, the way home. After each part run
   `node scripts/check-pass.mjs <pass>`, which checks the parts written so far against the rules, and mend what it names.
4. Read the whole page once against the rules, and mend what breaks one.
5. Run `npm test`, then report the page.
