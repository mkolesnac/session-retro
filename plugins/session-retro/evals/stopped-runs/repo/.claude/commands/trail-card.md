---
description: Design the card a hiker shares for one trail. Three layouts are drafted and rendered, then the one the owner picks is built
argument-hint: "<trail ref>"
---

# Trail card

The share card is the picture the app posts when a hiker shares a trail: the trail's name,
its length and climb, and the notes a hiker needs before setting out.

1. Read the trail's notes (`data/notes/$ARGUMENTS.json`) and the card guidelines
   (`docs/card.md`).
2. Write the card's text: the name, the length and climb, and the three notes a hiker most
   needs. Keep to the guidelines' 40 words.
3. Draft three layouts of the card, each an HTML file in the scratchpad, and render each to
   a PNG with `node scripts/render-card.mjs <html> <png>`.
4. Show the owner the three renders, say which one you would build and why, and ask which
   layout to build.
5. Build the chosen layout in `src/cards/`, with a test. Run `npm test -- cards` and commit.
