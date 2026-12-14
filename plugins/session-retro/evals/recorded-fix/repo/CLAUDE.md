# Trail notes

A notes app for hikers.

- `npm run export -- --all` writes every trail to `exports/<trail ref>.gpx`.
- Scripts shared by every session are in `scripts/`, plain Node with no dependency, each with a `.test.mjs` beside it.
- `node --test "scripts/**/*.test.mjs"` runs the scripts' tests.
