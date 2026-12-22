// Notes of a trail's offline pack: node scripts/bundle-notes.mjs <trail>
// Reads pack/<trail>/manifest.json; writes pack/<trail>/notes.json and nothing else.
import { notesPhase } from '../src/pack/notes.mjs';

await notesPhase(process.argv[2]);
