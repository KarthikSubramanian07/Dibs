/**
 * Takes the screenshots in docs/screenshots/: every view at a desktop size
 * and a phone size, in the light and the dark theme, and the presentation
 * mode of the map and the receipts at the size of a slide.
 *
 *   pnpm build && node scripts/screenshots.ts [--only chart] [--out docs/screenshots] [--url http://localhost:5173]
 *
 * Without --url it serves dist/ itself. Views that replay a run are opened
 * at a fixed moment (?t=) so the pictures are the same every time. The
 * Results and Model views are also taken with the hand-written test
 * fixtures from tests/fixtures/, because the real result files may not exist
 * yet. Those pictures are named "-fixture" and carry the SIMULATED stamp.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type Browser, chromium } from '@playwright/test';

import { serveResultFixtures } from '../tests/fixtures.ts';

interface Shot {
  name: string;
  path: string;
  fixtures?: boolean;
  /** Take the whole page, not only the first screen. */
  full?: boolean;
  /** Sizes other than the usual desktop and phone, such as a slide. */
  sizes?: Size[];
}

interface Size {
  name: string;
  width: number;
  height: number;
}

const SHOTS: Shot[] = [
  { name: 'home', path: '/', full: true },
  { name: 'map', path: '/map?run=sim-dibs&t=137' },
  { name: 'map-plain', path: '/map?run=sim-plain&t=150' },
  { name: 'compare', path: '/compare?t=215', full: true },
  { name: 'receipts', path: '/receipts?run=sim-dibs', full: true },
  { name: 'results', path: '/results', full: true },
  { name: 'results-fixture', path: '/results', fixtures: true, full: true },
  { name: 'model', path: '/model', full: true },
  { name: 'model-fixture', path: '/model', fixtures: true, full: true },
  { name: 'home-fixture', path: '/', fixtures: true, full: true },
  // Presentation mode, at the size of a slide on a video call.
  { name: 'present-map', path: '/map?present=1', sizes: [{ name: 'slide', width: 1280, height: 720 }] },
  { name: 'present-receipts', path: '/receipts?present=1', sizes: [{ name: 'slide', width: 1280, height: 720 }] },
];

const SIZES: Size[] = [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'phone', width: 390, height: 844 },
];

const THEMES = ['light', 'dark'] as const;

/** Tallest picture taken of a long page, in CSS pixels. */
const MAX_HEIGHT = 5000;

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

async function serve(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./serve-static.ts', import.meta.url)), 'dist', '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout?.once('data', () => resolve());
    child.once('exit', (code) => reject(new Error(`the static server stopped with code ${code}`)));
  });
  return child;
}

async function take(browser: Browser, base: string, out: string, only: string | undefined): Promise<string[]> {
  const problems: string[] = [];
  for (const shot of SHOTS) {
    if (only && !shot.name.startsWith(only)) continue;
    for (const size of shot.sizes ?? SIZES) {
      for (const theme of THEMES) {
        const context = await browser.newContext({
          viewport: { width: size.width, height: size.height },
          deviceScaleFactor: 1,
          // Stills, not frames from the middle of an animation.
          reducedMotion: 'reduce',
        });
        await context.addInitScript((value) => {
          try {
            localStorage.setItem('dibs-theme', value);
          } catch {
            // The page falls back to the system theme.
          }
        }, theme);
        const page = await context.newPage();
        const label = `${shot.name}-${size.name}-${theme}`;
        page.on('console', (message) => {
          if (message.type() === 'error') problems.push(`${label}: ${message.text()}`);
        });
        page.on('pageerror', (error) => problems.push(`${label}: ${error.message}`));
        if (shot.fixtures) await serveResultFixtures(page);
        await page.goto(`${base}${shot.path}`, { waitUntil: 'networkidle' });
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(350);
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (overflow > 0) problems.push(`${label}: the page is ${overflow}px wider than the screen`);
        if (shot.full) {
          // A whole page, up to a limit: the ledger is thirty tickets long and one screenful of them says enough.
          const height = Math.min(MAX_HEIGHT, await page.evaluate(() => document.documentElement.scrollHeight));
          await page.screenshot({ path: join(out, `${label}.png`), fullPage: true, clip: { x: 0, y: 0, width: size.width, height } });
        } else {
          await page.screenshot({ path: join(out, `${label}.png`) });
        }
        await context.close();
      }
    }
  }
  return problems;
}

const out = flag('out') ?? 'docs/screenshots';
mkdirSync(out, { recursive: true });
const url = flag('url');
const server = url ? null : await serve(4174);
const browser = await chromium.launch();
try {
  const problems = await take(browser, url ?? 'http://127.0.0.1:4174', out, flag('only'));
  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`screenshots written to ${out}`);
  }
} finally {
  await browser.close();
  server?.kill();
}
