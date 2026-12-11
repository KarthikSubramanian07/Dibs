/**
 * A plain static file server for the built site, with no rewrite rules:
 * a directory serves its index.html, and anything else that is missing
 * answers 404 with the not found page. It behaves like the simplest static
 * host, which is the point: if the site works here, it does not depend on a
 * host's routing tricks.
 *
 * The one thing it adds is content negotiation: a page asked for with
 * `Accept: text/markdown` answers with the Markdown copy the build wrote
 * beside it (see negotiate.ts), the same way Simon does.
 *
 *   node scripts/serve-static.ts [dist] [--port 4173]
 */

import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';

import { answer } from './negotiate.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const args = process.argv.slice(2);
const portFlag = args.indexOf('--port');
const port = Number(portFlag >= 0 ? args[portFlag + 1] : (process.env['PORT'] ?? 4173));
const root = resolve(args.find((arg, index) => !arg.startsWith('--') && index !== portFlag + 1) ?? 'dist');

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

createServer((request, response) => {
  const { pathname } = new URL(request.url ?? '/', 'http://localhost');
  const reply = answer(root, pathname, request.headers.accept, isFile);
  const type = reply.type ?? (reply.file ? TYPES[extname(reply.file)] : undefined) ?? 'application/octet-stream';
  response.writeHead(reply.status, { ...reply.headers, 'Content-Type': type });
  if (request.method === 'HEAD') response.end();
  else if (reply.file) createReadStream(reply.file).pipe(response);
  else response.end(reply.body ?? '');
}).listen(port, '127.0.0.1', () => {
  console.log(`serving ${root} at http://127.0.0.1:${port}`);
});
