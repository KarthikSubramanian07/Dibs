/**
 * Draws the favicon, the touch icon and the social card from the wordmark,
 * and writes them to public/. Run it again whenever the wordmark or the
 * palette changes:
 *
 *   node scripts/make-brand-assets.ts
 *
 * The SVG favicon is written directly. The PNG files are rendered with the
 * Chromium that Playwright installs, using the site's own fonts.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { chromium } from '@playwright/test';

import { B, D, I, S } from '../src/components/wordmark-paths.ts';
import { rng } from './simulate-run.ts';

const INK = '#0d1936';
const PAPER = '#e9edf2';
const DIBS = '#ffd21f';
const SEAT = '#bcc5d3';
const AGENTS = ['#dd7600', '#214cb2', '#33ce9d', '#931965', '#69b8fe', '#955005', '#8173e8', '#c85b8d'];

const PUBLIC = new URL('../public/', import.meta.url);

/** The mark at small sizes: the D alone, in its yellow slot. */
function icon(size: number, rounded: boolean): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 128 128">
  <rect width="128" height="128" ${rounded ? 'rx="14" ' : ''}fill="${DIBS}"/>
  <path transform="translate(32 20) scale(0.88)" d="${D}" fill="${INK}"/>
</svg>
`;
}

function wordmark(x: number, y: number, height: number): string {
  const scale = height / 100;
  const pad = 14;
  return `<g transform="translate(${x + pad * scale} ${y + pad * scale}) scale(${scale})">
    <rect x="${-pad}" y="${-pad}" width="${76 + pad * 2}" height="${100 + pad * 2}" fill="${DIBS}"/>
    <path d="${D}${I}${B}${S}" fill="${INK}"/>
  </g>`;
}

/** A few lanes of blocks, some of them claimed, as on the seating chart. Drawn from a fixed seed. */
function lanes(x: number, y: number, width: number, rows: number): string {
  const random = rng(7);
  const out: string[] = [];
  for (let row = 0; row < rows; row += 1) {
    const top = y + row * 34;
    let left = x;
    const end = x + width * (0.55 + random() * 0.45);
    while (left < end) {
      const w = Math.min(18 + Math.floor(random() * 90), end - left);
      const claimed = random() < 0.2;
      const color = claimed ? AGENTS[Math.floor(random() * AGENTS.length)] : SEAT;
      out.push(`<rect x="${left}" y="${top}" width="${w}" height="20" rx="1.5" fill="${color}"/>`);
      if (claimed) out.push(`<rect x="${left}" y="${top - 5}" width="${Math.min(w, 13)}" height="5" fill="${DIBS}"/>`);
      left += w + 3;
    }
  }
  return out.join('\n    ');
}

function card(fontUrl: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  @font-face { font-family: 'Big Shoulders'; src: url('${fontUrl}') format('woff2'); font-weight: 100 900; }
  html, body { margin: 0; }
  body { width: 1200px; height: 630px; background: ${PAPER}; overflow: hidden; }
  svg { display: block; }
  text { font-family: 'Big Shoulders', sans-serif; fill: ${INK}; }
</style></head><body>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  ${wordmark(64, 56, 132)}
  <text x="64" y="346" font-size="100" font-weight="800">Git has no concept of dibs.</text>
  <text x="66" y="402" font-size="38" font-weight="600" fill-opacity="0.72">Version control for teams of AI agents.</text>
  <g>
    ${lanes(64, 474, 1072, 4)}
  </g>
</svg>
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

writeFileSync(new URL('favicon.svg', PUBLIC), icon(128, true));
await png(iconPage(32, true), 32, 32, 'favicon-32.png');
await png(iconPage(180, false), 180, 180, 'apple-touch-icon.png');
await png(iconPage(512, false), 512, 512, 'icon-512.png');
const font = `data:font/woff2;base64,${readFileSync(new URL('fonts/big-shoulders.woff2', PUBLIC)).toString('base64')}`;
await png(card(font), 1200, 630, 'og.png');
console.log('wrote favicon.svg, favicon-32.png, apple-touch-icon.png, icon-512.png and og.png to public/');
