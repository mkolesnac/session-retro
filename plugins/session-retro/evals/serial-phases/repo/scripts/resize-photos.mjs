// Photos of a trail's offline pack: node scripts/resize-photos.mjs <trail>
// Reads pack/<trail>/manifest.json; writes pack/<trail>/photos/ and nothing else.
import { photosPhase } from '../src/pack/photos.mjs';

await photosPhase(process.argv[2]);
