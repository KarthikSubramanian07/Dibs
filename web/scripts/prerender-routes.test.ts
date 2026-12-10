import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { ROUTES } from '../src/routes.ts';
import { notFoundPage, pageFor, robots, sitemap } from './prerender-routes.ts';

const SITE = 'https://example.test';
const shell = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replaceAll('%SITE_URL%', SITE);

describe('the page written for each route', () => {
  it('carries the title, description and canonical address of its route', () => {
    for (const route of ROUTES) {
      const html = pageFor(shell, route, SITE);
      expect(html).toContain(`<title>${route.title}</title>`);
      expect(html).toContain(`<link rel="canonical" href="${SITE}${route.path}"`);
      expect(html).toContain(`property="og:url" content="${SITE}${route.path}"`);
      expect(html).toContain(route.description.replaceAll('"', '&quot;'));
    }
  });

  it('leaves the rest of the shell alone', () => {
    const route = ROUTES.find((candidate) => candidate.id === 'receipts')!;
    const html = pageFor(shell, route, SITE);
    expect(html).toContain('<div id="root"></div>');
    expect(html).toContain(`${SITE}/og.png`);
    expect(html.split('\n').length).toBe(shell.split('\n').length);
  });

  it('lists every route in the sitemap and points robots at it', () => {
    const map = sitemap(SITE, '2026-01-01');
    for (const route of ROUTES) expect(map).toContain(`<loc>${SITE}${route.path}</loc>`);
    expect(robots(SITE)).toContain(`Sitemap: ${SITE}/sitemap.xml`);
  });

  it('keeps the not found page out of search indexes', () => {
    const html = notFoundPage(shell);
    expect(html).toContain('<title>Not found | DIBS</title>');
    expect(html).toContain('<meta name="robots" content="noindex" />');
    expect(html).not.toContain('rel="canonical"');
  });
});
