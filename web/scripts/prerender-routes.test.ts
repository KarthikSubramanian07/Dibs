import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { ROUTES, markdownPath } from '../src/routes.ts';
import { docText } from '../src/views/pageDoc.ts';
import { NOT_FOUND, type SiteData, llmsTxt, loadSiteData, pageDoc } from './page-content.ts';
import { KEYWORDS, jsonLd, markdownFor, notFoundMarkdown, notFoundPage, pageFor, robots, sitemap, staticBlock } from './prerender-routes.ts';

const SITE = 'https://example.test';
const shell = readFileSync(new URL('../index.html', import.meta.url), 'utf8').replaceAll('%SITE_URL%', SITE);
const protocol = readFileSync(new URL('../../docs/PROTOCOL.md', import.meta.url), 'utf8');

/** Small result files in the shapes the pages read, with numbers no real file has, so the tests can tell where each number came from. */
const DATA: SiteData = {
  headcount: {
    source: { publisher: 'Example Lab', title: 'A Study', date: '2026-01-02', url: 'https://example.test/study' },
    rows: [
      { task: 'git', model_key: 'opus', model: 'Model X', task_subtitle: '', agents: 1, median_speedup_x: 1.111, cost_usd: 3.21 },
      { task: 'git', model_key: 'opus', model: 'Model X', task_subtitle: '', agents: 16, median_speedup_x: 1.222, cost_usd: 98.76 },
    ],
  },
  conflicts: {
    every_merge: {
      repos: 77,
      real_conflicts_parsed: 1000,
      real_conflicts_same_entity: 912,
      share_lo: 0.9,
      share_hi: 0.93,
      same_entity_overlaps: 400,
      same_entity_overlaps_git_clean: 123,
    },
    with_samples: null,
    repos_every_merge: 77,
    repos_sampled: 3,
  } as unknown as SiteData['conflicts'],
  fleet: { totals: { merges: 54321, replayed: 88, listed: 90 }, repositories: [], engines: {} } as unknown as SiteData['fleet'],
  repo: null,
  tla: null,
  model: null,
  run2: null,
  run3: null,
  bench: [],
  runs: null,
};

/** The visible text of some HTML: what a crawler that runs no JavaScript reads. */
function textOf(html: string): string {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z]+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function rootOf(html: string): string {
  const start = html.indexOf('<div id="root">');
  const end = html.indexOf('<noscript>');
  return html.slice(start, end);
}

describe('the page written for each route', () => {
  it('carries the title, description, canonical address and Markdown link of its route', () => {
    for (const route of ROUTES) {
      const html = pageFor(shell, route, SITE, pageDoc(route, DATA));
      expect(html).toContain(`<title>${route.title}</title>`);
      expect(html).toContain(`<link rel="canonical" href="${SITE}${route.path}"`);
      expect(html).toContain(`<link rel="alternate" type="text/markdown" href="/${markdownPath(route.path)}" />`);
      expect(html).toContain('<link rel="describedby" type="text/markdown" href="/llms.txt" />');
      expect(html).toContain(`property="og:url" content="${SITE}${route.path}"`);
      expect(html).toContain(route.description.replaceAll('"', '&quot;'));
    }
  });

  it('holds the page text in #root, one h1 and headings that never skip a level, with more than 500 characters', () => {
    for (const route of ROUTES) {
      const root = rootOf(pageFor(shell, route, SITE, pageDoc(route, DATA)));
      expect(root.match(/<h1>/g), route.path).toHaveLength(1);
      const levels = [...root.matchAll(/<h([1-6])>/g)].map((match) => Number(match[1]));
      expect(levels[0], route.path).toBe(1);
      for (let i = 1; i < levels.length; i += 1) expect(levels[i]! - levels[i - 1]!, `${route.path} heading ${i}`).toBeLessThanOrEqual(1);
      expect(textOf(root).length, route.path).toBeGreaterThan(500);
    }
  });

  it('hides the static copy for JavaScript readers before first paint', () => {
    expect(shell).toContain("document.documentElement.dataset.js = ''");
    expect(shell).toMatch(/\[data-js\] \.prerendered \{\s*display: none;/);
    expect(staticBlock(pageDoc(ROUTES[0]!, DATA))).toMatch(/^<div class="prerendered">/);
  });

  it('reads every number on the home page from the result files', () => {
    const text = docText(pageDoc(ROUTES[0]!, DATA));
    for (const expected of ['$3.21', '1.111x', '$98.76', '1.222x', 'Example Lab', '91.2%', '912 of the 1,000', '77 codebases', '54,321 merges']) expect(text).toContain(expected);
    // The numbers of the real files are not typed into the page.
    for (const real of ['$5.25', '$202.75', '1.269x']) expect(text).not.toContain(real);
    // A missing file leaves its sentences out instead of filling in a number.
    const empty = docText(pageDoc(ROUTES[0]!, { ...DATA, headcount: null, conflicts: null, fleet: null }));
    expect(empty).not.toContain('$');
    expect(empty).not.toContain('%');
  });

  it('says plainly what dibs is, and uses every JSON-LD keyword in the home page text', () => {
    const home = ROUTES[0]!;
    expect(home.title).toContain('coordination protocol');
    expect(home.description).toContain('coordination protocol for teams of coding agents');
    const doc = pageDoc(home, DATA);
    expect(doc.title).toContain('coordination protocol for teams of coding agents');
    const text = docText(doc).toLowerCase();
    for (const keyword of KEYWORDS) expect(text).toContain(keyword.toLowerCase());
  });

  it('gives the home page, and only the home page, valid JSON-LD with no organization and no email', () => {
    const home = pageFor(shell, ROUTES[0]!, SITE, pageDoc(ROUTES[0]!, DATA));
    const scripts = [...home.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    const data = JSON.parse(scripts[0]![1]!) as { '@graph': Record<string, unknown>[] };
    const software = data['@graph'].find((node) => Array.isArray(node['@type']) && (node['@type'] as string[]).includes('SoftwareApplication'))!;
    expect(software).toMatchObject({
      name: 'dibs',
      applicationCategory: 'DeveloperApplication',
      license: 'https://opensource.org/licenses/MIT',
      codeRepository: 'https://github.com/KarthikSubramanian07/Dibs',
      offers: { '@type': 'Offer', price: '0' },
      keywords: KEYWORDS,
    });
    const person = data['@graph'].find((node) => node['@type'] === 'Person')!;
    expect(person).toMatchObject({ name: 'Karthik Subramanian', sameAs: ['https://github.com/KarthikSubramanian07'] });
    expect(JSON.stringify(data)).not.toMatch(/Organization|@[a-z0-9-]+\.[a-z]{2,}|email|telephone|address/i);
    for (const route of ROUTES.slice(1)) expect(pageFor(shell, route, SITE, pageDoc(route, DATA))).not.toContain('application/ld+json');
    expect(jsonLd(SITE, 'a </script> b')).not.toContain('</script> b');
  });

  it('writes a Markdown copy of each page that starts with its h1', () => {
    for (const route of ROUTES) {
      const markdown = markdownFor(pageDoc(route, DATA), route, SITE);
      expect(markdown).toMatch(/^# \S/);
      expect(markdown.length).toBeGreaterThan(400);
      expect(markdown).toContain(`${SITE}/llms.txt`);
      expect(markdown).not.toMatch(/<[a-z]/);
    }
  });

  it('lists every route and llms.txt in the sitemap and points robots at both', () => {
    const map = sitemap(SITE, '2026-01-01');
    for (const route of ROUTES) expect(map).toContain(`<loc>${SITE}${route.path}</loc>`);
    expect(map).toContain(`<loc>${SITE}/llms.txt</loc>`);
    expect(robots(SITE)).toContain(`Sitemap: ${SITE}/sitemap.xml`);
    expect(robots(SITE)).toContain(`${SITE}/llms.txt`);
  });

  it('keeps the not found page out of search indexes, with a way on in HTML and Markdown', () => {
    const html = notFoundPage(shell, NOT_FOUND);
    expect(html).toContain('<title>Not found | dibs</title>');
    expect(html).toContain('<meta name="robots" content="noindex" />');
    expect(html).not.toContain('rel="canonical"');
    expect(textOf(rootOf(html))).toContain('Nobody has dibs on this page.');
    const markdown = notFoundMarkdown(SITE);
    expect(markdown.length).toBeGreaterThanOrEqual(20);
    expect(markdown).toMatch(/^# Not found/);
    expect(markdown).toContain('404');
    expect(markdown).toContain(`${SITE}/llms.txt`);
    expect(markdown).toContain(`${SITE}/sitemap.xml`);
  });
});

describe('llms.txt', () => {
  const text = llmsTxt(SITE, ROUTES);
  const lines = text.split('\n');

  it('follows the llmstxt.org layout: H1, blockquote, base URL, H3 details, then H2 lists of links', () => {
    expect(lines[0]).toBe('# dibs');
    expect(lines[2]).toMatch(/^> dibs is an open source coordination protocol for coding agents/);
    expect(text).toContain(`Base URL: ${SITE}/`);
    expect(text.match(/^# /gm)).toHaveLength(1);
    for (const heading of ['### When to use dibs', '### When not to use it', '### How an agent calls it']) expect(lines).toContain(heading);
    const firstH2 = lines.findIndex((line) => line.startsWith('## '));
    expect(lines.slice(0, firstH2).some((line) => line.startsWith('### '))).toBe(true);
    // After the first H2, every section is a list of links.
    for (const line of lines.slice(firstH2)) {
      if (line === '' || line.startsWith('## ')) continue;
      expect(line).toMatch(/^- \[[^\]]+\]\([^)]+\)(: .+)?$/);
    }
  });

  it('links the Markdown copy of every page', () => {
    for (const route of ROUTES) expect(text).toContain(`](${markdownPath(route.path)}): `);
  });

  it('names only endpoints and commands the protocol defines', () => {
    const endpoints = [...text.matchAll(/`(GET|POST|DELETE) (\/[^`?]*)/g)].map((match) => `${match[1]} ${match[2]!.trim()}`);
    expect(endpoints.length).toBeGreaterThan(10);
    for (const endpoint of endpoints) expect(protocol, endpoint).toContain(endpoint);
    const code = [...text.matchAll(/```sh\n([\s\S]*?)```/g)].map((match) => match[1]).join('\n');
    const commands = [...code.matchAll(/^dibs ([a-z-]+(?: verify)?)/gm)].map((match) => `dibs ${match[1]}`);
    expect(commands.length).toBeGreaterThan(6);
    for (const command of commands) expect(protocol, command).toContain(`\`${command}`);
    for (const tool of ['dibs_map', 'dibs_call', 'dibs_release', 'dibs_who', 'dibs_land']) expect(protocol).toContain(tool);
  });
});

// When the build has synced the real result files, the real pages must read them too.
const SYNCED = new URL('../public', import.meta.url).pathname;
describe.skipIf(!existsSync(`${SYNCED}/data/measured/index.json`))('the pages over the synced result files', () => {
  it('state the published bill from the file', () => {
    const data = loadSiteData(SYNCED);
    const doc = JSON.parse(readFileSync(`${SYNCED}/data/measured/published/frontier_headcount.json`, 'utf8')) as { rows: { task: string; model_key: string; agents: number; cost_usd: number }[] };
    const solo = doc.rows.find((row) => row.task === 'git' && row.model_key === 'opus' && row.agents === 1)!;
    expect(docText(pageDoc(ROUTES[0]!, data))).toContain(`$${solo.cost_usd.toFixed(2)}`);
    for (const route of ROUTES) expect(docText(pageDoc(route, data)).length, route.path).toBeGreaterThan(500);
  });
});
