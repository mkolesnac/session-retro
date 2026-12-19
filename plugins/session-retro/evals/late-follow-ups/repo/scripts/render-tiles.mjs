// Renders a trail's map tiles for its offline guide: node scripts/render-tiles.mjs <trail> [--style topographic|relief|lines]
import { renderTiles } from '../src/guide/tiles.mjs';

await renderTiles(process.argv[2], process.argv.includes('--style') ? process.argv[process.argv.indexOf('--style') + 1] : 'topographic');
