/**
 * Content negotiation for the static servers (scripts/serve-static.ts and
 * ../scripts/serve-dist.mjs). Every page is built twice, as HTML for
 * browsers and as Markdown for agents (map/index.html and map.md, and so
 * on), and one address answers with whichever the Accept header prefers.
 *
 * The rules follow https://acceptmarkdown.com/guides/accept-parsing:
 *
 *  1. Each type the server can produce is scored by the most specific
 *     Accept entry that matches it (text/markdown beats text/* beats *\/*),
 *     and its score is that entry's q.
 *  2. The highest score wins. A tie goes to the more specific match, then
 *     to the entry listed first, then to the server's own order, so
 *     "text/markdown, text/html, *\/*" gets Markdown and "*\/*" gets HTML.
 *  3. q=0 means "not this", never a weak yes.
 *  4. A missing or empty header is no constraint. A header that only
 *     rejects types allows everything it does not name. When every type is
 *     ruled out the answer is null, which a page turns into a 406.
 *
 * simon/api/negotiate.go is the same algorithm for Simon, and both are
 * tested against the same table. This file has no imports beyond Node's
 * own, so plain `node` can load it from a .mjs file.
 */

import { join, normalize, sep } from 'node:path';

/** What a page is available as, in the server's order of preference. text/plain is the Markdown under a type plain clients ask for. */
export const PAGE_OFFERS = ['text/html', 'text/markdown', 'text/plain'] as const;

interface MediaRange {
  type: string;
  sub: string;
  q: number;
}

/** The media ranges of an Accept header in header order, skipping entries that are not one or whose q is not a number from 0 to 1. */
export function parseAccept(header: string): MediaRange[] {
  const out: MediaRange[] = [];
  for (const entry of header.split(',')) {
    const [range = '', ...params] = entry.split(';');
    const slash = range.indexOf('/');
    if (slash < 0) continue;
    const type = range.slice(0, slash).trim().toLowerCase();
    const sub = range.slice(slash + 1).trim().toLowerCase();
    if (type === '' || sub === '' || (type === '*' && sub !== '*')) continue;
    let q = 1;
    let valid = true;
    for (const param of params) {
      const eq = param.indexOf('=');
      const key = (eq < 0 ? param : param.slice(0, eq)).trim().toLowerCase();
      if (key !== 'q') continue;
      const text = eq < 0 ? '' : param.slice(eq + 1).trim();
      const value = Number(text);
      if (text === '' || !Number.isFinite(value) || value < 0 || value > 1) valid = false;
      q = value;
      break;
    }
    if (valid) out.push({ type, sub, q });
  }
  return out;
}

/** The most specific range that matches an offer, as [index, specificity], or [-1, -1]. Between equally specific ranges the first listed counts. */
function bestMatch(ranges: MediaRange[], offer: string): [number, number] {
  const [type, sub] = offer.split('/');
  let index = -1;
  let specificity = -1;
  ranges.forEach((range, i) => {
    let s = -1;
    if (range.type === type && range.sub === sub) s = 2;
    else if (range.type === type && range.sub === '*') s = 1;
    else if (range.type === '*' && range.sub === '*') s = 0;
    if (s > specificity) {
      index = i;
      specificity = s;
    }
  });
  return [index, specificity];
}

/** The offer to serve for an Accept header, or null when the header rules out every offer. */
export function negotiate(accept: string | string[] | undefined, offers: readonly string[]): string | null {
  if (offers.length === 0) return null;
  const ranges = parseAccept(Array.isArray(accept) ? accept.join(',') : (accept ?? ''));
  if (ranges.length === 0) return offers[0] ?? null;
  if (!ranges.some((range) => range.q > 0)) {
    // Only refusals: anything not refused is fine.
    return offers.find((offer) => bestMatch(ranges, offer)[0] < 0) ?? null;
  }
  let best: string | null = null;
  let bestQ = 0;
  let bestSpec = -1;
  let bestIndex = 0;
  for (const offer of offers) {
    const [i, spec] = bestMatch(ranges, offer);
    const q = i < 0 ? 0 : (ranges[i]?.q ?? 0);
    if (q <= 0) continue;
    if (best === null || q > bestQ || (q === bestQ && (spec > bestSpec || (spec === bestSpec && i < bestIndex)))) {
      best = offer;
      bestQ = q;
      bestSpec = spec;
      bestIndex = i;
    }
  }
  return best;
}

/** The Markdown copy of a page shell, relative to the root: map/index.html has map.md, the home page's index.html has index.md. */
export function markdownName(htmlName: string): string {
  const dir = htmlName.split('/').slice(0, -1).join('/');
  return dir === '' ? 'index.md' : `${dir}.md`;
}

/** Types these servers always give the text files the build writes. */
export const TEXT_TYPES: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

export interface Answer {
  status: number;
  /** The file to send, or null when `body` is the answer. */
  file: string | null;
  body: string | null;
  /** The type to send, or null to take it from the file's extension. */
  type: string | null;
  headers: Record<string, string>;
}

/**
 * What a static server answers for a path under root: a page shell, by the
 * Accept header, as its HTML or its Markdown copy (406 when neither is
 * acceptable); any other file as it is; and for a missing path the not
 * found page with status 404, again as HTML or Markdown. Pages carry
 * Vary: Accept, and a Link header names the Markdown copy and llms.txt.
 */
export function answer(root: string, pathname: string, accept: string | string[] | undefined, isFile: (path: string) => boolean): Answer {
  let relative: string | null = null;
  try {
    // Without its trailing slash, so /map/ and /map are the same page.
    const candidate = normalize(join(root, decodeURIComponent(pathname))).replace(/[\\/]+$/, '') || root;
    if (candidate === root || candidate.startsWith(root + sep)) {
      const rel = candidate.slice(root.length + 1).split(sep).join('/');
      if (rel !== '' && isFile(candidate)) relative = rel;
      else if (isFile(join(candidate, 'index.html'))) relative = rel === '' ? 'index.html' : `${rel}/index.html`;
    }
  } catch {
    // A path that cannot be decoded is not a file.
  }

  if (relative !== null && relative !== 'index.html' && !relative.endsWith('/index.html')) {
    const dot = relative.lastIndexOf('.');
    const ext = dot < 0 ? '' : relative.slice(dot);
    return { status: 200, file: join(root, relative), body: null, type: TEXT_TYPES[ext] ?? null, headers: {} };
  }

  if (relative !== null) {
    const markdown = markdownName(relative);
    const hasMarkdown = isFile(join(root, markdown));
    const offers = hasMarkdown ? PAGE_OFFERS : PAGE_OFFERS.slice(0, 1);
    const chosen = negotiate(accept, offers);
    const headers: Record<string, string> = { Vary: 'Accept' };
    // Links per https://llmstxt.org: the Markdown copy, and llms.txt, which describes every page.
    const describedBy = isFile(join(root, 'llms.txt')) ? '</llms.txt>; rel="describedby"' : null;
    const alternate = hasMarkdown ? `</${markdown}>; rel="alternate"; type="text/markdown"` : null;
    if (chosen === null) {
      headers['Cache-Control'] = 'no-store';
      const list = offers.map((offer) => `- ${offer}\n`).join('');
      return { status: 406, file: null, body: `406 Not Acceptable. This page is available as:\n${list}`, type: 'text/plain; charset=utf-8', headers };
    }
    if (chosen === 'text/html') {
      const links = [alternate, describedBy].filter((link) => link !== null);
      if (links.length > 0) headers['Link'] = links.join(', ');
      return { status: 200, file: join(root, relative), body: null, type: 'text/html; charset=utf-8', headers };
    }
    if (describedBy) headers['Link'] = describedBy;
    return { status: 200, file: join(root, markdown), body: null, type: `${chosen}; charset=utf-8`, headers };
  }

  // Not a file and not a page. An unknown address is a 404 whatever the client accepts.
  const html = join(root, '404.html');
  const markdown = join(root, '404.md');
  const offers = [...(isFile(html) ? ['text/html'] : []), ...(isFile(markdown) ? ['text/markdown', 'text/plain'] : [])];
  if (offers.length === 0) return { status: 404, file: null, body: 'Not found\n', type: 'text/plain; charset=utf-8', headers: {} };
  const chosen = negotiate(accept, offers) ?? offers[0] ?? 'text/html';
  const headers: Record<string, string> = isFile(markdown) ? { Vary: 'Accept' } : {};
  return { status: 404, file: chosen === 'text/html' ? html : markdown, body: null, type: `${chosen}; charset=utf-8`, headers };
}
