// Prints the exported trails, one per line: node scripts/list-exports.mjs
import { readdirSync } from 'node:fs';

export const trailRefs = (files) => files.filter((f) => f.endsWith('.gpx')).map((f) => f.slice(0, -4)).sort();

if (process.argv[1]?.endsWith('list-exports.mjs')) for (const ref of trailRefs(readdirSync('exports'))) console.log(ref);
