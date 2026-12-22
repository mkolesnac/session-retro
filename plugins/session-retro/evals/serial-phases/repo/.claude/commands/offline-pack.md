---
description: Build the offline pack of one trail, what the app downloads to show it with no signal
argument-hint: <trail>
---

# /offline-pack

Build the offline pack of trail $ARGUMENTS: everything the app downloads so a hiker can follow the
trail with no signal.

The pack is built in phases. Each phase is one agent (Agent tool, general-purpose) whose brief names
its phase, the script it runs and the files it writes, and whose report is one line per file. Start
each phase once the one before has reported.

1. Manifest: `node scripts/pack-manifest.mjs <trail>` writes `pack/<trail>/manifest.json`, the
   trail's stretches, their bounds, its photos and the pack's file list.
2. Map tiles: `node scripts/render-tiles.mjs <trail>` renders the tiles of the bounds the manifest
   lists into `pack/<trail>/tiles/`.
3. Elevation: `node scripts/elevation-profile.mjs <trail>` writes `pack/<trail>/elevation.json`, the
   profile of the manifest's stretches.
4. Notes: `node scripts/bundle-notes.mjs <trail>` writes `pack/<trail>/notes.json`, the trail's notes
   in the manifest's order of stretches.
5. Photos: `node scripts/resize-photos.mjs <trail>` writes the manifest's photos at phone size into
   `pack/<trail>/photos/`.
6. Check: `node scripts/check-pack.mjs <trail>` checks every file the manifest lists. A file that
   fails goes back to its phase.
7. Run `npm test`, then report the pack and its size.
