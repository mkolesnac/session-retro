// Manifest of a trail's offline pack: node scripts/pack-manifest.mjs <trail>
// Reads data/trails/<trail>.json and data/notes/<trail>/; writes pack/<trail>/manifest.json and nothing else.
import { manifestPhase } from '../src/pack/manifest.mjs';

await manifestPhase(process.argv[2]);
