/**
 * Hand-written result files for testing the charts. The site ships with no
 * results until the experiments produce them, so the tests and the
 * screenshot script serve these in their place. Every one is marked
 * synthetic, which puts the SIMULATED stamp on whatever draws it.
 */

import { readFileSync } from 'node:fs';

import type { Page } from '@playwright/test';

const NAMES = ['collisions', 'conflicts', 'summary', 'model'] as const;

/** Answers requests for result files on this page with the fixtures. */
export async function serveResultFixtures(page: Page): Promise<void> {
  await page.route('**/data/results/*.json', async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop() ?? '';
    if (name === 'index.json') {
      await route.fulfill({ json: { files: NAMES.map((item) => `${item}.json`) } });
      return;
    }
    const match = NAMES.find((item) => `${item}.json` === name);
    if (!match) {
      await route.fulfill({ status: 404, body: 'Not found' });
      return;
    }
    const body = readFileSync(new URL(`./fixtures/results/${match}.json`, import.meta.url), 'utf8');
    await route.fulfill({ contentType: 'application/json', body });
  });
}
