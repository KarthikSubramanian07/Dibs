/**
 * Draws the favicon, the touch icons and the social card, and writes them to
 * public/. Run it again whenever the wordmark or the palette changes:
 *
 *   node scripts/make-brand-assets.ts
 *
 * The icon is the wordmark's first letter, a lowercase d in Bricolage
 * Grotesque 700, white on the accent. Its outline is below so the SVG
 * favicon needs no font. It was read from public/fonts/bricolage.woff2 with
 * fontTools (instantiateVariableFont at wght 700, opsz 96, then SVGPathPen
 * with the y axis flipped). The PNG files and the social card are rendered
 * with the Chromium that Playwright installs, using the site's own fonts.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';

/** Keep in step with --accent in src/styles/tokens.css. */
const ACCENT = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8').match(/--accent:\s*(#[0-9a-fA-F]{6})/)?.[1] ?? '#f03a0e';
const INK = '#111111';
const GREY = '#737370';
const RULE = '#e4e4e1';

/** The letter d, Bricolage Grotesque 700, in font units with the baseline at y = 0. Bounds x 24.7 to 530.3, y -695 to 13.7. */
const D_PATH = 'M226.7 13.7Q170 13.7 124.3 -16.7Q78.7 -47 51.7 -109.3Q24.7 -171.7 24.7 -267.3Q24.7 -358 49.2 -418.3Q73.7 -478.7 118 -508.8Q162.3 -539 221.3 -539Q269 -539 305 -519Q341 -499 364 -456.7Q387 -414.3 396 -347.7H405.3Q400 -385 395.2 -419Q390.3 -453 387.8 -483.8Q385.3 -514.7 385.3 -541.3V-695H530L529.7 -196.3L530.3 0H403L405.7 -166.3H398.3Q386.7 -106.7 363.8 -66.5Q341 -26.3 307 -6.3Q273 13.7 226.7 13.7ZM274.3 -102.7Q298.3 -102.7 319 -113.8Q339.7 -125 354.5 -146Q369.3 -167 377.8 -195.2Q386.3 -223.3 386.3 -257.3V-264.7Q386.3 -291.3 380.7 -314.8Q375 -338.3 365 -357.2Q355 -376 341 -389.5Q327 -403 310 -410.2Q293 -417.3 274.3 -417.3Q241 -417.3 217.7 -395.8Q194.3 -374.3 182.7 -338.5Q171 -302.7 171 -258.3Q171 -214.7 183 -179.2Q195 -143.7 218.2 -123.2Q241.3 -102.7 274.3 -102.7Z';

const PUBLIC = new URL('../public/', import.meta.url);

function icon(size: number, rounded: boolean): string {
  // Fit the letter's ink box (506 by 709 units) into the middle of a 128 square.
  const scale = 76 / 709;
  const x = 64 - ((24.7 + 530.3) / 2) * scale;
  const y = 64 + ((695 - 13.7) / 2) * scale;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 128 128">
  <rect width="128" height="128" ${rounded ? 'rx="28" ' : ''}fill="${ACCENT}"/>
  <path transform="translate(${x.toFixed(2)} ${y.toFixed(2)}) scale(${scale.toFixed(5)})" d="${D_PATH}" fill="#ffffff"/>
</svg>
`;
}

function card(display: string, text: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  @font-face { font-family: 'Bricolage Grotesque'; src: url('${display}') format('woff2'); font-weight: 500 800; }
  @font-face { font-family: 'Inter'; src: url('${text}') format('woff2'); font-weight: 400 700; }
  html, body { margin: 0; }
  body { width: 1200px; height: 630px; background: #ffffff; color: ${INK}; overflow: hidden; box-sizing: border-box; padding: 64px 72px; display: flex; flex-direction: column; justify-content: space-between; font-family: 'Inter', sans-serif; }
  .mark { font-family: 'Bricolage Grotesque'; font-weight: 700; font-size: 52px; line-height: 1; letter-spacing: -0.01em; }
  h1 { margin: 0; font-family: 'Bricolage Grotesque'; font-weight: 650; font-size: 84px; line-height: 0.98; letter-spacing: -0.045em; }
  h1 span { color: ${ACCENT}; }
  .foot { display: flex; justify-content: space-between; align-items: baseline; padding-top: 22px; border-top: 1px solid ${RULE}; font-size: 24px; color: ${GREY}; }
</style></head><body>
  <div class="mark">dibs</div>
  <h1>One agent: $5.25.<br>Thirty-two agents: $202.75.<br><span>Same answer.</span></h1>
  <div class="foot"><span>Multiplayer for agents</span><span>Published by Replit Frontier, 2026-11-19</span></div>
</body></html>`;
}

async function png(html: string, width: number, height: number, name: string): Promise<void> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: fileURLToPath(new URL(name, PUBLIC)), clip: { x: 0, y: 0, width, height }, omitBackground: true });
  } finally {
    await browser.close();
  }
}

function iconPage(size: number, rounded: boolean): string {
  return `<!doctype html><html><body style="margin:0;background:transparent">${icon(size, rounded)}</body></html>`;
}

const font = (file: string) => `data:font/woff2;base64,${readFileSync(new URL(`fonts/${file}`, PUBLIC)).toString('base64')}`;

writeFileSync(new URL('favicon.svg', PUBLIC), icon(128, true));
await png(iconPage(32, true), 32, 32, 'favicon-32.png');
await png(iconPage(180, false), 180, 180, 'apple-touch-icon.png');
await png(iconPage(512, false), 512, 512, 'icon-512.png');
await png(card(font('bricolage.woff2'), font('inter.woff2')), 1200, 630, 'og.png');
console.log('wrote favicon.svg, favicon-32.png, apple-touch-icon.png, icon-512.png and og.png to public/');
