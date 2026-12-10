/**
 * A house started a moment ago, with a key it made at start and no receipt
 * printed yet: the situation of every fresh deploy. The receipts page in
 * presentation mode first stands in with the recorded run, then must move to
 * the first live receipt and verify it against the live key, never check a
 * recorded receipt against the live key. Forging flips the verdict, and
 * "Put it back" restores it. The ordinary receipts page must verify too.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { resolve } from 'node:path';

import { expect, test } from '@playwright/test';

const PORT = 4179;
const BASE = `http://127.0.0.1:${PORT}`;
let house: ChildProcess | null = null;

test.beforeAll(async () => {
  test.setTimeout(240_000);
  house = spawn(process.execPath, [resolve(import.meta.dirname, '..', '..', 'scripts', 'house-server.ts'), '--port', String(PORT)], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const until = Date.now() + 200_000;
  for (;;) {
    try {
      if ((await fetch(`${BASE}/v1/house`)).ok) break;
    } catch {
      // Not up yet.
    }
    if (Date.now() > until) throw new Error('the fresh house did not start');
    await new Promise((done) => setTimeout(done, 250));
  }
});

test.afterAll(() => {
  house?.kill('SIGTERM');
});

test('a fresh house: the newest live receipt verifies against the key made at start, forging flips it and putting it back restores it', async ({ page }) => {
  await page.goto(`${BASE}/receipts?present=1`);
  const verdict = page.locator('.forgery__verdict');
  // Until the house prints its first receipt, the recorded run stands in under its banner, and verifies against its own key.
  await expect(verdict).toContainText(/Verifies\.|Not checked\./, { timeout: 15_000 });
  // Then the first live receipt takes its place, checked against the live key.
  await expect(page.locator('.present__banner')).toHaveCount(0, { timeout: 90_000 });
  await expect(verdict).toContainText('Verifies.');
  await expect(page.locator('.forgery__card')).toContainText('house-');
  await page.getByRole('button', { name: 'Forge the cost' }).click();
  await expect(verdict).toContainText('Does not verify.');
  // A forged receipt stays on screen while the house keeps landing behind it.
  await page.waitForTimeout(3000);
  await expect(verdict).toContainText('Does not verify.');
  await page.getByRole('button', { name: 'Put it back' }).click();
  await expect(verdict).toContainText('Verifies.');

  await page.goto(`${BASE}/receipts`);
  await expect(page.getByText(/Every hash and every signature checks out/)).toBeVisible({ timeout: 30_000 });
});
