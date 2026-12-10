/**
 * Presentation mode on the static site, where no coordinator answers: the
 * map runs the guided sequence on the recorded house run under a banner,
 * the receipts page forges and resets, and both pages can be framed by a
 * page of another origin and driven from it. The same sequence against a
 * live Simon is in tests/house/present.house.ts.
 */

import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 1280, height: 720 } });

const steps = (page: import('@playwright/test').Page) => page.locator('.guide__steps li');

/** The "refused" tag sits beside the holder's name in the refused block, never over it. */
async function expectTagClearOfHolder(page: import('@playwright/test').Page): Promise<void> {
  const overlap = await page.evaluate(() => {
    const block = document.querySelector('.mech__fn.is-refused');
    const holder = block?.querySelector('.mech__holder');
    const tag = block?.querySelector('.mech__refusal');
    if (!holder || !tag) return 'missing';
    const range = document.createRange();
    range.selectNodeContents(holder);
    const text = range.getBoundingClientRect();
    const box = tag.getBoundingClientRect();
    if (text.width === 0) return 'empty';
    return text.right > box.left && text.left < box.right && text.bottom > box.top && text.top < box.bottom ? 'overlap' : 'clear';
  });
  expect(overlap).toBe('clear');
}

test('presentation mode hides the navigation and replays the five steps of a recorded agent, honestly labelled', async ({ page }) => {
  await page.goto('/map?present=1');
  await expect(page.locator('.topbar')).toHaveCount(0);
  await expect(page.locator('.present__banner')).toContainText('Replaying a recorded run');
  await expect(steps(page)).toHaveCount(5);

  // Next answers the button, the N key, the right arrow and a message from a parent window.
  await page.getByRole('button', { name: /Next/ }).click();
  await expect(steps(page).nth(0)).toHaveClass(/is-done/);
  const agent = /house-[a-z]+/.exec(await page.locator('.guide__big').innerText())?.[0] ?? '';
  expect(agent).not.toBe('');

  await page.keyboard.press('n');
  await expect(page.locator('.guide__card--refused')).toContainText('is held by house-');
  await expect(page.locator('.mech__fn.is-refused')).toHaveCount(1);
  await expectTagClearOfHolder(page);

  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.guide__card--granted')).toContainText(`${agent}'s`);

  await page.evaluate(() => window.postMessage({ type: 'dibs-present', action: 'next' }, '*'));
  await expect(page.locator('.guide__stages .is-passed')).toHaveCount(4);

  await page.keyboard.press('n');
  await expect(page.locator('.guide__ticket')).toContainText(agent);
  await expect(page.locator('.guide__ticket .ticket__verdict')).toHaveText('Verified');
  await expect(page.getByRole('button', { name: /Done/ })).toBeDisabled();

  await page.getByRole('button', { name: 'Restart' }).click();
  await expect(page.locator('.guide__steps li.is-done')).toHaveCount(0);
  await expect(page.locator('.guide__big')).toContainText('Five steps');
});

test('the refused tag leaves the holder readable at desktop and phone width', async ({ page }) => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 720 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.goto('/map?present=1');
    await expect(steps(page)).toHaveCount(5);
    await page.getByRole('button', { name: /Next/ }).click();
    await expect(steps(page).nth(0)).toHaveClass(/is-done/);
    await page.getByRole('button', { name: /Next/ }).click();
    await expect(page.locator('.mech__fn.is-refused')).toHaveCount(1);
    await expectTagClearOfHolder(page);
    // The worst case: a short function that gets no spare width, so the block is only as wide as its text.
    await page.addStyleTag({ content: '.mech__fn.is-refused { flex-grow: 0 !important; }' });
    await expectTagClearOfHolder(page);
  }
});

test('the receipts in presentation mode verify, catch a forged cost, and put it back', async ({ page }) => {
  await page.goto('/receipts?present=1');
  await expect(page.locator('.topbar')).toHaveCount(0);
  await expect(page.locator('.present__banner')).toContainText('Replaying a recorded run');
  const verdict = page.locator('.forgery__verdict');
  await expect(verdict).toContainText('Verifies.');
  await page.getByRole('button', { name: 'Forge the cost' }).click();
  await expect(verdict).toContainText('Does not verify.');
  await expect(verdict).toContainText('no longer matches the hash');
  await expect(page.locator('.forgery__facts .is-different')).toHaveCount(1);
  await page.getByRole('button', { name: 'Put it back' }).click();
  await expect(verdict).toContainText('Verifies.');
});

test('the presentation pages can be framed by another origin and driven from it', async ({ page, baseURL }) => {
  for (const path of ['/map?present=1', '/receipts?present=1']) {
    const response = await page.request.get(path);
    expect(response.headers()['x-frame-options']).toBeUndefined();
    expect(response.headers()['content-security-policy'] ?? '').not.toContain('frame-ancestors');
    expect(await response.text()).not.toMatch(/frame-ancestors|X-Frame-Options/i);
  }
  // A parent on another origin: the test server's address under a different host name.
  const other = (baseURL ?? '').replace('127.0.0.1', 'localhost');
  await page.goto(`${other}/robots.txt`);
  await page.setContent(`<iframe id="deck" src="${baseURL}/map?present=1" width="1200" height="680"></iframe>`);
  const frame = page.frameLocator('#deck');
  await expect(frame.locator('.guide__steps li')).toHaveCount(5);
  await page.evaluate(() => (document.getElementById('deck') as HTMLIFrameElement).contentWindow?.postMessage({ type: 'dibs-present', action: 'next' }, '*'));
  await expect(frame.locator('.guide__steps li').nth(0)).toHaveClass(/is-done/);
});

test('inside a frame the deck keys go to the parent, and the arrow no longer moves the map', async ({ page, baseURL }) => {
  await page.goto(`${baseURL}/robots.txt`);
  await page.setContent(`<iframe id="deck" src="${baseURL}/map?present=1" width="1200" height="680"></iframe>`);
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { seen: string[] }).seen = seen;
    window.addEventListener('message', (event) => {
      const data = event.data as { type?: string; key?: string };
      if (data?.type === 'dibs-key' && data.key) seen.push(data.key);
    });
  });
  const frame = page.frameLocator('#deck');
  await expect(frame.locator('.guide__steps li')).toHaveCount(5);
  await frame.locator('.guide__big').click();
  for (const key of ['ArrowRight', 'ArrowLeft', 'PageDown', 'PageUp', 'b', 'r']) await page.keyboard.press(key);
  await expect.poll(() => page.evaluate(() => (window as unknown as { seen: string[] }).seen)).toEqual(['ArrowRight', 'ArrowLeft', 'PageDown', 'PageUp', 'b', 'r']);
  await expect(frame.locator('.guide__steps li.is-done')).toHaveCount(0);
  // N still moves the map inside the frame.
  await page.keyboard.press('n');
  await expect(frame.locator('.guide__steps li').nth(0)).toHaveClass(/is-done/);
});
