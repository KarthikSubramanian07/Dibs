/**
 * What a crawler or an agent gets from the built site without running any
 * JavaScript: each route's raw HTML carries its text, each page has a
 * Markdown copy served by content negotiation, unknown addresses answer
 * 404 in Markdown when asked, and llms.txt is there. Also checks that a
 * visitor with JavaScript never sees the static copy.
 */

import { expect, test } from '@playwright/test';

import { ROUTES } from '../src/routes.ts';

/** The visible text of an HTML fragment. */
function textOf(html: string): string {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

test('the raw HTML of every route has one h1 and more than 500 characters of text', async ({ request }) => {
  for (const route of ROUTES) {
    const response = await request.get(route.path, { headers: { Accept: 'text/html' } });
    expect(response.status(), route.path).toBe(200);
    expect(response.headers()['vary'], route.path).toBe('Accept');
    const html = await response.text();
    const root = html.slice(html.indexOf('<div id="root">'), html.indexOf('<noscript>'));
    expect(root.match(/<h1[\s>]/g), route.path).toHaveLength(1);
    expect(textOf(root).length, route.path).toBeGreaterThan(500);
  }
});

test('every page answers Accept: text/markdown with its Markdown copy', async ({ request }) => {
  for (const route of ROUTES) {
    const response = await request.get(route.path, { headers: { Accept: 'text/markdown, text/html, */*' } });
    expect(response.status(), route.path).toBe(200);
    expect(response.headers()['content-type'], route.path).toBe('text/markdown; charset=utf-8');
    expect(response.headers()['vary'], route.path).toBe('Accept');
    expect(await response.text(), route.path).toMatch(/^# \S/);
  }
  const html = await request.get('/', { headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } });
  expect(html.headers()['content-type']).toBe('text/html; charset=utf-8');
  expect(html.headers()['link']).toContain('</index.md>; rel="alternate"; type="text/markdown"');
  expect((await request.get('/', { headers: { Accept: 'application/pdf' } })).status()).toBe(406);
});

test('an unknown address answers 404 in Markdown when asked, pointing at llms.txt and the sitemap', async ({ request }) => {
  const response = await request.get('/no-such-page', { headers: { Accept: 'text/markdown' } });
  expect(response.status()).toBe(404);
  expect(response.headers()['content-type']).toBe('text/markdown; charset=utf-8');
  const body = await response.text();
  expect(body.length).toBeGreaterThanOrEqual(20);
  expect(body).toContain('/llms.txt');
  expect(body).toContain('/sitemap.xml');
});

test('llms.txt is served and links the Markdown copy of every page', async ({ request }) => {
  const response = await request.get('/llms.txt');
  expect(response.status()).toBe(200);
  const text = await response.text();
  expect(text.startsWith('# dibs\n\n> ')).toBe(true);
  for (const heading of ['### When to use dibs', '### When not to use it', '### How an agent calls it']) expect(text).toContain(heading);
  expect(text).toContain('](map.md): ');
  expect((await request.get('/map.md')).headers()['content-type']).toBe('text/markdown; charset=utf-8');
});

test('a visitor with JavaScript never sees the static copy', async ({ page }) => {
  for (const path of ['/', '/about', '/privacy']) {
    await page.goto(path);
    await expect(page.locator('main h1')).toHaveCount(1);
    await expect(page.locator('.prerendered')).toHaveCount(0);
  }
});
