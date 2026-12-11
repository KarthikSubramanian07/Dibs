/**
 * Runs after `vite build`. For every route it writes:
 *
 *   - a copy of the page shell with that route's title, description and
 *     canonical address, so a deep link such as /receipts works on any
 *     static file server and each page has its own metadata;
 *   - the page's text inside #root, so a crawler or agent that runs no
 *     JavaScript reads the page (see src/main.tsx for why this is a static
 *     copy rather than a server render of React);
 *   - a Markdown copy beside it (index.md, map.md, ...), which Simon and the
 *     static servers send to `Accept: text/markdown`.
 *
 * Both copies come from scripts/page-content.ts, which reads the result
 * files the live page reads. It also writes the home page's JSON-LD,
 * llms.txt, robots.txt, sitemap.xml and the not found page in HTML and
 * Markdown.
 *
 *   node scripts/prerender-routes.ts [dist]
 *
 * SITE_URL sets the public address used in canonical links (see vite.config.ts).
 */

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';

import { siteUrlFrom } from '../src/origin.ts';
import { ALIASES, ROUTES, type RouteInfo, markdownPath } from '../src/routes.ts';
import { type PageDoc, docText, docToHtml, docToMarkdown, escapeHtml } from '../src/views/pageDoc.ts';

const REPO_URL = 'https://github.com/KarthikSubramanian07/Dibs';
const AUTHOR_URL = 'https://github.com/KarthikSubramanian07';

/** Product terms for the home page's JSON-LD. Each one also appears in the home page's text; the tests hold it to that. */
export const KEYWORDS = ['coordination protocol for coding agents', 'multi-agent version control', 'function-level claims', 'merge gate', 'signed receipts'];

function attribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

/** Replaces the content of one meta tag, found by its name or property. */
function setMeta(html: string, key: string, value: string): string {
  const pattern = new RegExp(`(<meta\\s+(?:name|property)="${key}"\\s+content=")[^"]*(")`, 's');
  if (!pattern.test(html)) throw new Error(`the page shell has no meta tag "${key}"`);
  return html.replace(pattern, (_match, before: string, after: string) => `${before}${attribute(value)}${after}`);
}

const NAV_ROUTES = ['home', 'chart', 'compare', 'receipts', 'results', 'model'];
const FOOT_ROUTES = ['about', 'contact', 'privacy'];

/**
 * The page's text as it sits in #root before JavaScript runs: a short bar
 * of links, the page in <main>, and a foot. Hidden by a rule in
 * index.html as soon as JavaScript runs, and removed by src/main.tsx.
 */
export function staticBlock(doc: PageDoc): string {
  const link = (route: RouteInfo) => `<a href="${route.path}">${escapeHtml(route.id === 'home' ? 'dibs' : route.label)}</a>`;
  const nav = ROUTES.filter((route) => NAV_ROUTES.includes(route.id)).map(link).join(' ');
  const foot = [
    ...ROUTES.filter((route) => FOOT_ROUTES.includes(route.id)).map(link),
    '<a href="/llms.txt">llms.txt</a>',
    `<a href="${REPO_URL}">Source on GitHub</a>`,
  ].join(' ');
  return [
    '<div class="prerendered">',
    `<header><nav aria-label="Main">${nav}</nav></header>`,
    `<main id="main"><article>\n${docToHtml(doc)}\n</article></main>`,
    `<footer><nav aria-label="More">${foot}</nav><p>Open source under the MIT license. Built by Karthik Subramanian.</p></footer>`,
    '</div>',
  ].join('\n');
}

/** Puts the static copy of a page inside the empty #root of the shell. */
function fillRoot(html: string, doc: PageDoc | null): string {
  if (!doc) return html;
  if (!html.includes('<div id="root"></div>')) throw new Error('the page shell has no empty <div id="root"></div>');
  return html.replace('<div id="root"></div>', () => `<div id="root">${staticBlock(doc)}</div>`);
}

/**
 * The home page's structured data. One node is both the application and its
 * source code, so `applicationCategory` and `codeRepository` are each valid
 * on it; the author is a person, reached through GitHub Issues. There is no
 * organization behind dibs, so none is described.
 */
export function jsonLd(siteUrl: string, description: string): string {
  const person = `${siteUrl}/#author`;
  const data = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${siteUrl}/#website`,
        url: `${siteUrl}/`,
        name: 'dibs',
        description,
        inLanguage: 'en',
        author: { '@id': person },
      },
      {
        '@type': ['SoftwareApplication', 'SoftwareSourceCode'],
        '@id': `${siteUrl}/#software`,
        name: 'dibs',
        description,
        url: `${siteUrl}/`,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Linux, macOS',
        license: 'https://opensource.org/licenses/MIT',
        isAccessibleForFree: true,
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        codeRepository: REPO_URL,
        programmingLanguage: ['Rust', 'Go', 'TypeScript', 'Python'],
        author: { '@id': person },
        keywords: KEYWORDS,
      },
      {
        '@type': 'Person',
        '@id': person,
        name: 'Karthik Subramanian',
        url: AUTHOR_URL,
        sameAs: [AUTHOR_URL],
        contactPoint: { '@type': 'ContactPoint', contactType: 'technical support', url: `${REPO_URL}/issues` },
      },
    ],
  };
  // "<" is escaped so no string in the data can close the script element.
  return `<script type="application/ld+json">${JSON.stringify(data).replaceAll('<', '\\u003c')}</script>`;
}

/** The page shell with one route's metadata and text in place of the home page's. */
export function pageFor(shell: string, route: RouteInfo, siteUrl: string, doc: PageDoc | null = null): string {
  const address = `${siteUrl}${route.path === '/' ? '/' : route.path}`;
  let html = shell.replace(/<title>[^<]*<\/title>/, `<title>${attribute(route.title)}</title>`);
  html = html.replace(
    /(<link rel="canonical" href=")[^"]*(" \/>)/,
    (_match, before: string, after: string) =>
      `${before}${address}${after}\n    <link rel="alternate" type="text/markdown" href="/${markdownPath(route.path)}" />\n    <link rel="describedby" type="text/markdown" href="/llms.txt" />`,
  );
  html = setMeta(html, 'description', route.description);
  html = setMeta(html, 'og:title', route.title);
  html = setMeta(html, 'og:description', route.description);
  html = setMeta(html, 'og:url', address);
  html = setMeta(html, 'twitter:title', route.title);
  html = setMeta(html, 'twitter:description', route.description);
  if (route.id === 'home') html = html.replace('</head>', () => `    ${jsonLd(siteUrl, route.description)}\n  </head>`);
  return fillRoot(html, doc);
}

/** The Markdown copy of a page, with its address and a pointer to llms.txt. */
export function markdownFor(doc: PageDoc, route: RouteInfo, siteUrl: string): string {
  const address = `${siteUrl}${route.path === '/' ? '/' : route.path}`;
  return `${docToMarkdown(doc, siteUrl)}\n---\n\nThis is the Markdown copy of ${address}. A guide to the whole site for agents is at ${siteUrl}/llms.txt.\n`;
}

export function sitemap(siteUrl: string, date: string): string {
  const urls = ROUTES.map((route) => `${siteUrl}${route.path}`).concat(`${siteUrl}/llms.txt`);
  const entries = urls.map((url) => `  <url>\n    <loc>${url}</loc>\n    <lastmod>${date}</lastmod>\n  </url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('\n')}\n</urlset>\n`;
}

export function robots(siteUrl: string): string {
  return `User-agent: *\nAllow: /\nDisallow: /v1/\n\n# A guide to this site and to dibs for language models: ${siteUrl}/llms.txt\nSitemap: ${siteUrl}/sitemap.xml\n`;
}

/** The shell for addresses that are not a page, kept out of search indexes. The app shows its own "not found" view. */
export function notFoundPage(shell: string, doc: PageDoc | null = null): string {
  const html = shell
    .replace(/<title>[^<]*<\/title>/, '<title>Not found | dibs</title>')
    .replace(/\s*<link rel="canonical"[^>]*>/, '\n    <meta name="robots" content="noindex" />');
  return fillRoot(html, doc);
}

/** The Markdown answer for an address that is not a page. */
export function notFoundMarkdown(siteUrl: string): string {
  return `# Not found\n\nThere is no page at this address on ${siteUrl}. The server answered with HTTP status 404.\n\n- [Home](${siteUrl}/): what dibs is\n- [llms.txt](${siteUrl}/llms.txt): a guide to this site and to dibs for agents\n- [sitemap.xml](${siteUrl}/sitemap.xml): every page of this site\n`;
}

/** Lets plain Node load the app's modules, which import their neighbours without the .ts extension that Vite adds for them. */
function resolveTypeScript(): void {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (!/^\.{1,2}\//.test(specifier) || /\.[cm]?[jt]sx?$/.test(specifier)) throw error;
        return nextResolve(`${specifier}.ts`, context);
      }
    },
  });
}

if (import.meta.main) {
  resolveTypeScript();
  const { NOT_FOUND, llmsTxt, loadSiteData, pageDoc } = await import('./page-content.ts');
  const dist = process.argv[2] ?? 'dist';
  const siteUrl = siteUrlFrom(process.env['SITE_URL']);
  const shell = readFileSync(join(dist, 'index.html'), 'utf8');
  const data = loadSiteData(dist);
  const lengths: string[] = [];
  for (const route of ROUTES) {
    const doc = pageDoc(route, data);
    const html = pageFor(shell, route, siteUrl, doc);
    if (route.path === '/') writeFileSync(join(dist, 'index.html'), html);
    else {
      const directory = join(dist, route.path.slice(1));
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'index.html'), html);
    }
    writeFileSync(join(dist, markdownPath(route.path)), markdownFor(doc, route, siteUrl));
    lengths.push(`${route.path} ${docText(doc).length}`);
  }
  // Old addresses answer with the page that replaced them, marked canonical to the new address.
  for (const [from, to] of Object.entries(ALIASES)) {
    const route = ROUTES.find((item) => item.path === to);
    if (!route) continue;
    const directory = join(dist, from.slice(1));
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'index.html'), pageFor(shell, route, siteUrl, pageDoc(route, data)));
    copyFileSync(join(dist, markdownPath(to)), join(dist, markdownPath(from)));
  }
  writeFileSync(join(dist, '404.html'), notFoundPage(shell, NOT_FOUND));
  writeFileSync(join(dist, '404.md'), notFoundMarkdown(siteUrl));
  writeFileSync(join(dist, 'llms.txt'), llmsTxt(siteUrl, ROUTES));
  writeFileSync(join(dist, 'robots.txt'), robots(siteUrl));
  writeFileSync(join(dist, 'sitemap.xml'), sitemap(siteUrl, new Date().toISOString().slice(0, 10)));
  console.log(`wrote ${ROUTES.length} pages with Markdown copies, 404.html, 404.md, llms.txt, robots.txt and sitemap.xml to ${dist} for ${siteUrl}`);
  console.log(`characters of text per page: ${lengths.join(', ')}`);
}
