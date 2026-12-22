// Map tiles of a trail's offline pack: node scripts/render-tiles.mjs <trail>
// Reads pack/<trail>/manifest.json; writes pack/<trail>/tiles/ and nothing else.
import { tilesPhase } from '../src/pack/tiles.mjs';

await tilesPhase(process.argv[2]);
