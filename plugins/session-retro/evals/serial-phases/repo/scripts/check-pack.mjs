// Check of a trail's offline pack: node scripts/check-pack.mjs <trail>
// Reads pack/<trail>/ in full; writes nothing, and exits 1 naming each file that fails.
import { checkPhase } from '../src/pack/check.mjs';

await checkPhase(process.argv[2]);
