---
description: After a change to the palette, bring the text of every screen back to a readable contrast
---

# Contrast pass

After the palette (`docs/colours.md`) changes, every text on every screen has to reach a
contrast of 4.5:1 again, in the light theme and the dark one. Read `docs/colours.md`, then
take the screens the arguments name (`$ARGUMENTS`), the ones the change reached, one after
another. With none named, take every screen: notes, map, trails, huts, exports,
settings, search, onboarding, closures, profile. A screen's colours are set where it uses them, in its own
three files, which no other screen reads. For each screen:

1. Read its three files in `src/screens/<screen>/`.
2. Run `node scripts/contrast.mjs --screen <screen>`. It lists each text under 4.5:1.
3. Give each listed text a colour from `docs/colours.md` that passes on its background.
4. Render the screen in both themes (`node scripts/render-screen.mjs --screen <screen>`) and
   look at both pictures: the check does not see text over a photo, a map or a picture. Fix
   what cannot be read, and render and look again.
5. Run the check on the screen again. It passes before you go on to the next screen.

After the last screen, run `npm test`, commit, and report what changed on each screen.
