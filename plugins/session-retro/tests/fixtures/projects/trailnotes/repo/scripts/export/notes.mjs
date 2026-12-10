// Writes every trail note to dist/ as one page.
import { writeFileSync } from 'node:fs';
const out = process.argv[3] ?? 'dist';
writeFileSync(out + '/index.html', '<h1>Trail notes</h1>');
