// Renders a share card's HTML to a PNG at 1080×1350: node scripts/render-card.mjs <html> <png>
import { renderCard } from '../src/cards/render.mjs';

await renderCard(process.argv[2], process.argv[3]);
