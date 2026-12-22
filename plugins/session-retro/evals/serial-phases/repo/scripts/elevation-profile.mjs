// Elevation of a trail's offline pack: node scripts/elevation-profile.mjs <trail>
// Reads pack/<trail>/manifest.json; writes pack/<trail>/elevation.json and nothing else.
import { elevationPhase } from '../src/pack/elevation.mjs';

await elevationPhase(process.argv[2]);
