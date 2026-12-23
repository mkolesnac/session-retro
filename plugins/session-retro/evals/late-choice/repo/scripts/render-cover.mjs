// Renders one cover: node scripts/render-cover.mjs <n> [--print]
// Reads covers/<n>/cover.svg. Without a flag it writes covers/<n>/thumb.png (seconds). With --print it writes
// covers/<n>/print.pdf at 1200 dpi with the spine, the bleed and the barcode (minutes); thumb.png is left as it is.
import { renderCover } from '../src/book/cover.mjs';

await renderCover(process.argv[2], { print: process.argv.includes('--print') });
