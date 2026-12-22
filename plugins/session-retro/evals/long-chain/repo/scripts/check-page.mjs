// npm run check:page: checks a built guide page: every link, text contrast, the layout at 360, 768 and 1280 px.
// Reads guide/<trail>/site/ in full; writes nothing.
import { checkPage } from '../src/guide/check.mjs';

await checkPage(process.argv[2]);
