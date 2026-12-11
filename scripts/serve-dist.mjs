// Static file server for the fallback in scripts/replit-run.sh. It listens
// on all interfaces, which Replit requires, and otherwise behaves like the
// simplest static host: a directory serves its index.html, and anything
// missing answers 404 with 404.html. Like Simon, it answers a page asked
// for with `Accept: text/markdown` with the Markdown copy the build wrote
// beside it; web/scripts/negotiate.ts holds those rules for both Node
// servers (Node 24 loads the TypeScript file as it is).
//
//   node scripts/serve-dist.mjs DIR PORT

import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';

import { answer } from '../web/scripts/negotiate.ts';

const root = resolve(process.argv[2] ?? 'web/dist');
const port = Number(process.argv[3] ?? process.env.PORT ?? 8080);

const TYPES = {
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

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// Files with no extension, such as /v1/healthz, are JSON on this site.
function typeOf(file) {
  return TYPES[extname(file)] ?? (extname(file) === '' ? 'application/json; charset=utf-8' : 'application/octet-stream');
}

createServer((req, res) => {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');
  const reply = answer(root, pathname, req.headers.accept, isFile);
  res.writeHead(reply.status, { ...reply.headers, 'content-type': reply.type ?? (reply.file ? typeOf(reply.file) : 'text/plain; charset=utf-8') });
  if (req.method === 'HEAD') res.end();
  else if (reply.file) createReadStream(reply.file).pipe(res);
  else res.end(reply.body ?? '');
}).listen(port, '0.0.0.0', () => {
  console.log(`serving ${root} on 0.0.0.0:${port}`);
});
