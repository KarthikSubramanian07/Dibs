/**
 * Runs after `vite build`. Writes a copy of the page shell at every route,
 * with that route's title, description and canonical address, so a deep link
 * such as /receipts works on any static file server and each page has its
 * own metadata for search engines and link previews. Also writes robots.txt,
 * sitemap.xml and a 404 page.
 *
 *   node scripts/prerender-routes.ts [dist]
 *
 * SITE_URL sets the public address used in canonical links (see vite.config.ts).
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ALIASES, ROUTES, type RouteInfo } from '../src/routes.ts';

export const DEFAULT_SITE_URL = 'https://dibs.pages.dev';

function attribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

/** Replaces the content of one meta tag, found by its name or property. */
function setMeta(html: string, key: string, value: string): string {
  const pattern = new RegExp(`(<meta\\s+(?:name|property)="${key}"\\s+content=")[^"]*(")`, 's');
  if (!pattern.test(html)) throw new Error(`the page shell has no meta tag "${key}"`);
  return html.replace(pattern, (_match, before: string, after: string) => `${before}${attribute(value)}${after}`);
}

/** The page shell with one route's metadata in place of the home page's. */
export function pageFor(shell: string, route: RouteInfo, siteUrl: string): string {
  const address = `${siteUrl}${route.path === '/' ? '/' : route.path}`;
  let html = shell.replace(/<title>[^<]*<\/title>/, `<title>${attribute(route.title)}</title>`);
  html = html.replace(/(<link rel="canonical" href=")[^"]*(")/, (_match, before: string, after: string) => `${before}${address}${after}`);
  html = setMeta(html, 'description', route.description);
  html = setMeta(html, 'og:title', route.title);
  html = setMeta(html, 'og:description', route.description);
  html = setMeta(html, 'og:url', address);
  html = setMeta(html, 'twitter:title', route.title);
  html = setMeta(html, 'twitter:description', route.description);
  return html;
}

export function sitemap(siteUrl: string, date: string): string {
  const urls = ROUTES.map((route) => `  <url>\n    <loc>${siteUrl}${route.path}</loc>\n    <lastmod>${date}</lastmod>\n  </url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
}

export function robots(siteUrl: string): string {
  return `User-agent: *\nAllow: /\nDisallow: /v1/\n\nSitemap: ${siteUrl}/sitemap.xml\n`;
}

/** The shell for addresses that are not a page. The app shows its own "not found" view. */
export function notFoundPage(shell: string): string {
  return shell
    .replace(/<title>[^<]*<\/title>/, '<title>Not found | DIBS</title>')
    .replace(/\s*<link rel="canonical"[^>]*>/, '\n    <meta name="robots" content="noindex" />');
}

if (import.meta.main) {
  const dist = process.argv[2] ?? 'dist';
  const siteUrl = (process.env['SITE_URL'] ?? DEFAULT_SITE_URL).replace(/\/$/, '');
  const shell = readFileSync(join(dist, 'index.html'), 'utf8');
  for (const route of ROUTES) {
    if (route.path === '/') continue;
    const directory = join(dist, route.path.slice(1));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'index.html'), pageFor(shell, route, siteUrl));
  }
  // Old addresses answer with the page that replaced them, marked canonical to the new address.
  for (const [from, to] of Object.entries(ALIASES)) {
    const route = ROUTES.find((item) => item.path === to);
    if (!route) continue;
    const directory = join(dist, from.slice(1));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'index.html'), pageFor(shell, route, siteUrl));
  }
  writeFileSync(join(dist, '404.html'), notFoundPage(shell));
  writeFileSync(join(dist, 'robots.txt'), robots(siteUrl));
  writeFileSync(join(dist, 'sitemap.xml'), sitemap(siteUrl, new Date().toISOString().slice(0, 10)));
  console.log(`wrote ${ROUTES.length - 1} route pages, 404.html, robots.txt and sitemap.xml to ${dist} for ${siteUrl}`);
}
