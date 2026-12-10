/**
 * The guided sequence against a running `simon house`, whose scripted bots
 * claim and land while the test runs. Every step picks its target from the
 * live map at the moment it runs, so these pass whatever the bots are doing.
 * Two presenters at once must both finish, under different names.
 */

import { type Browser, type Page, expect, test } from '@playwright/test';

const STEP_MS = 60_000;

async function next(page: Page, index: number): Promise<string> {
  await page.getByRole('button', { name: /^Next/ }).click();
  const step = page.locator('.guide__steps li').nth(index);
  // Every step shows that it is running at once, well inside two seconds.
  await expect(step).toHaveClass(/is-running|is-done/, { timeout: 2000 });
  await expect(step).toHaveClass(/is-done/, { timeout: STEP_MS });
  return page.locator('.guide__result').innerText();
}

async function runSequence(page: Page): Promise<{ name: string; refusedBy: string; landed: string }> {
  await page.goto('/map?present=1');
  await expect(page.locator('.present__banner')).toHaveCount(0);
  await expect(page.locator('.mech__agents')).toContainText('house-');

  const joined = await next(page, 0);
  const name = /visitor-wren(-\d)?/.exec(joined)?.[0] ?? '';
  expect(name).not.toBe('');
  await expect(page.locator('.mech__agents li.is-me')).toContainText(name);

  const refused = await next(page, 1);
  expect(refused).toContain('Refused.');
  const refusedBy = /held by (\S+?)[,.]/.exec(refused)?.[1] ?? '';
  expect(refusedBy).not.toBe(name);

  const granted = await next(page, 2);
  expect(granted).toContain('Dibs.');
  const entity = /^(\S+) is yours/m.exec(granted)?.[1] ?? '';
  expect(entity).not.toBe('');
  await expect(page.locator('.mech__fn.is-mine')).toContainText(entity);

  const landed = await next(page, 3);
  expect(landed).toContain('Landed.');
  await expect(page.locator('.guide__stages .is-passed')).toHaveCount(4);

  await next(page, 4);
  const ticket = page.locator('.guide__ticket');
  await expect(ticket).toContainText(name);
  await expect(ticket.locator('.ticket__verdict')).toHaveText('Verified');
  return { name, refusedBy, landed };
}

async function presenter(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  return context.newPage();
}

test('a presenter joins, is refused by the holder, calls dibs, lands through the gate and reads a verified receipt', async ({ browser }) => {
  const page = await presenter(browser);
  const result = await runSequence(page);
  expect(result.refusedBy).toMatch(/^house-|^visitor-/);

  // Restart leaves Simon, so the sequence runs again from the start under the same name.
  await page.getByRole('button', { name: 'Restart' }).click();
  await expect(page.locator('.guide__steps li.is-done')).toHaveCount(0);
  await expect(page.locator('.mech__agents')).not.toContainText(result.name, { timeout: 5000 });
  const again = await next(page, 0);
  expect(again).toContain(result.name);
  await page.context().close();
});

test('the refused function stays held on the map, by the agent the card names, for as long as the refusal is on screen', async ({ browser }) => {
  const page = await presenter(browser);
  await page.goto('/map?present=1');
  await expect(page.locator('.mech__agents')).toContainText('house-');
  await next(page, 0);
  const refused = await next(page, 1);
  const [, entity, holder] = /(\S+) is held by (\S+?)[,.]/.exec(refused) ?? [];
  expect(entity && holder).toBeTruthy();
  // Longer than a house bot ever holds a function before it lands, so the live claim has ended by the last look.
  const pinned = page.locator('.mech__fn.is-pinned');
  for (let look = 0; look < 30; look += 1) {
    await expect(pinned).toHaveCount(1);
    await expect(pinned.locator('.mech__name')).toHaveText(entity as string);
    await expect(pinned.locator('.mech__holder')).toHaveText(holder as string);
    await expect(pinned.locator('.mech__refusal')).toBeVisible();
    await expect(page.locator('.guide__result')).toContainText(`${entity} is held by ${holder}`);
    await page.waitForTimeout(500);
  }
  // The next step lets the block go back to the live map.
  await next(page, 2);
  await expect(pinned).toHaveCount(0);
  await page.context().close();
});

test('the whole sequence finishes at phone width', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const result = await runSequence(page);
  expect(result.landed).toContain('Landed.');
  await context.close();
});

test('two presenters at once both finish, under their own names', async ({ browser }) => {
  const [one, two] = await Promise.all([presenter(browser), presenter(browser)]);
  if (!one || !two) throw new Error('no pages');
  const [a, b] = await Promise.all([runSequence(one), runSequence(two)]);
  expect(a.name).not.toBe(b.name);
  await Promise.all([one.context().close(), two.context().close()]);
});

test('the receipts page forges the newest live receipt and catches it', async ({ browser }) => {
  const page = await presenter(browser);
  await page.goto('/receipts?present=1');
  await expect(page.locator('.present__banner')).toHaveCount(0);
  const verdict = page.locator('.forgery__verdict');
  await expect(verdict).toContainText('Verifies.', { timeout: 30_000 });
  // A scripted landing spends no tokens: the page says so, and points to real agents' bills.
  const bill = page.locator('.forgery__bill');
  await expect(bill).toContainText('so this bill is $0.00');
  await expect(bill.getByRole('link', { name: 'the eight-agent run' })).toHaveAttribute('href', '/results#collide');
  await page.getByRole('button', { name: 'Forge the cost' }).click();
  await expect(verdict).toContainText('Does not verify.');
  await page.getByRole('button', { name: 'Put it back' }).click();
  await expect(verdict).toContainText('Verifies.');
  await page.context().close();
});
