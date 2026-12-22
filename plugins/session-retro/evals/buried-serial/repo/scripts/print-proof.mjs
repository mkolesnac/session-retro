// Renders trail-book pages for print and checks each for overflow: node scripts/print-proof.mjs <page.md>...
// Reads only the pages it is given; writes their proofs under proofs/ and nothing else.
import { proof } from '../src/book/proof.mjs';

await proof(process.argv.slice(2));
