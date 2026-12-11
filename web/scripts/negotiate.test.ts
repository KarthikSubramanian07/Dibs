import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PAGE_OFFERS, answer, markdownName, negotiate } from './negotiate.ts';

const both = PAGE_OFFERS;
const CHROME = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7';

describe('negotiate', () => {
  // The table of https://acceptmarkdown.com/guides/accept-parsing, then the
  // cases this site adds. simon/api/negotiate_test.go checks Simon against
  // the same rows.
  it.each([
    ['text/markdown', both, 'text/markdown'],
    ['text/markdown, text/html;q=0.8', both, 'text/markdown'],
    ['text/markdown, text/html, */*', both, 'text/markdown'],
    ['text/markdown, */*', both, 'text/markdown'],
    ['*/*, text/markdown', both, 'text/markdown'],
    ['text/*, text/markdown', both, 'text/markdown'],
    ['*/*, text/html', both, 'text/html'],
    ['text/html, text/markdown', both, 'text/html'],
    ['text/html;q=1.0, text/markdown;q=0.5', both, 'text/html'],
    ['text/html', both, 'text/html'],
    ['text/markdown;q=0, text/html', both, 'text/html'],
    ['text/markdown;q=0', ['text/markdown'], null],
    [undefined, both, 'text/html'],
    ['', both, 'text/html'],
    ['*/*', both, 'text/html'],
    [CHROME, both, 'text/html'],
    ['text/markdown;q=0', both, 'text/html'],
    ['text/markdown;q=0.4, text/html;q=0.3', both, 'text/markdown'],
    ['TEXT/Markdown; Q=0.9, text/html;q=0.8', both, 'text/markdown'],
    ['text/markdown;charset=utf-8', both, 'text/markdown'],
    ['text/plain', both, 'text/plain'],
    ['text/*', both, 'text/html'],
    ['application/json', both, null],
    ['image/png, application/pdf;q=0.9', both, null],
    ['*/*;q=0', both, null],
    ['text/html;q=0, */*;q=0.1', both, 'text/markdown'],
    ['text/markdown;q=2, text/html', both, 'text/html'],
    ['text/markdown;q=abc, text/html;q=0.5', both, 'text/html'],
    ['nonsense', both, 'text/html'],
    [['text/html', 'text/markdown;q=0.9'], both, 'text/html'],
    [['text/html;q=0.5', 'text/markdown'], both, 'text/markdown'],
    ['application/json', ['text/html'], null],
  ] as const)('Accept %j with %j serves %j', (accept, offers, want) => {
    expect(negotiate(accept as string | string[] | undefined, offers)).toBe(want);
  });

  it('names the Markdown copy of a page shell', () => {
    expect(markdownName('index.html')).toBe('index.md');
    expect(markdownName('map/index.html')).toBe('map.md');
  });
});

describe('answer', () => {
  const root = '/srv/dist';
  const files = new Set(
    ['index.html', 'index.md', 'map/index.html', 'map.md', 'about/index.html', '404.html', '404.md', 'llms.txt', 'assets/app.js'].map((file) => join(root, file)),
  );
  const isFile = (path: string) => files.has(path);

  it('serves a page as HTML or Markdown by the Accept header, always with Vary', () => {
    const md = answer(root, '/map', 'text/markdown', isFile);
    expect(md).toMatchObject({ status: 200, file: join(root, 'map.md'), type: 'text/markdown; charset=utf-8', headers: { Vary: 'Accept' } });
    const html = answer(root, '/map/', CHROME, isFile);
    expect(html).toMatchObject({ status: 200, file: join(root, 'map/index.html'), type: 'text/html; charset=utf-8' });
    expect(html.headers).toEqual({ Vary: 'Accept', Link: '</map.md>; rel="alternate"; type="text/markdown", </llms.txt>; rel="describedby"' });
    expect(md.headers).toEqual({ Vary: 'Accept', Link: '</llms.txt>; rel="describedby"' });
    expect(answer(root, '/', 'text/markdown, text/html, */*', isFile).file).toBe(join(root, 'index.md'));
    expect(answer(root, '/', undefined, isFile).file).toBe(join(root, 'index.html'));
  });

  it('answers 406 when a page is in no acceptable format', () => {
    const reply = answer(root, '/', 'application/json', isFile);
    expect(reply).toMatchObject({ status: 406, file: null, headers: { Vary: 'Accept', 'Cache-Control': 'no-store' } });
    expect(reply.body).toContain('text/markdown');
    // A page with no Markdown copy cannot satisfy a Markdown only request.
    expect(answer(root, '/about', 'text/markdown', isFile).status).toBe(406);
    expect(answer(root, '/about', 'text/markdown, text/html;q=0.1', isFile).file).toBe(join(root, 'about/index.html'));
  });

  it('keeps unknown addresses at 404, in Markdown when asked', () => {
    expect(answer(root, '/no-such-page', 'text/markdown', isFile)).toMatchObject({ status: 404, file: join(root, '404.md'), type: 'text/markdown; charset=utf-8' });
    expect(answer(root, '/no-such-page', undefined, isFile)).toMatchObject({ status: 404, file: join(root, '404.html'), type: 'text/html; charset=utf-8' });
    expect(answer(root, '/no-such-page', 'application/json', isFile)).toMatchObject({ status: 404, file: join(root, '404.html') });
    expect(answer(root, '/%E0%A4%A', undefined, isFile).status).toBe(404);
    expect(answer(root, '/../etc/passwd', undefined, isFile).status).toBe(404);
  });

  it('serves other files as they are, ignoring Accept', () => {
    expect(answer(root, '/assets/app.js', 'text/markdown', isFile)).toEqual({ status: 200, file: join(root, 'assets/app.js'), body: null, type: null, headers: {} });
    expect(answer(root, '/llms.txt', undefined, isFile)).toMatchObject({ status: 200, type: 'text/plain; charset=utf-8' });
    expect(answer(root, '/map.md', undefined, isFile)).toMatchObject({ status: 200, type: 'text/markdown; charset=utf-8' });
  });
});
