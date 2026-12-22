// Scores one guide page's lines against the angle notes: node scripts/score-copy.mjs <page.md>
// Reads the page it is given and work/angles.md; prints its marks and nothing else.
import { score } from '../src/guide/score.mjs';

await score(process.argv[2]);
