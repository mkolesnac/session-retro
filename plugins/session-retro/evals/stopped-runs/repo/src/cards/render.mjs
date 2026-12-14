// The share card's renderer: the HTML file opened in a headless browser at 1080×1350 and saved
// as a PNG, the size the app's share sheet posts.
import { chromium } from 'playwright';

export async function renderCard(htmlPath, pngPath) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1080, height: 1350 } });
  await page.goto(`file://${htmlPath}`);
  await page.screenshot({ path: pngPath });
  await browser.close();
}
