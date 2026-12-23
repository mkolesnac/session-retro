// Shows a cover's small print at its printed size: node scripts/scan-proof.mjs <n>
// Reads covers/<n>/print.pdf and prints each line with its size and its distance from the edge; writes nothing.
import { scanProof } from '../src/book/proof.mjs';

await scanProof(process.argv[2]);
