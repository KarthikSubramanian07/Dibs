// Static file server for the fallback in scripts/replit-run.sh. It listens
// on all interfaces, which Replit requires, and otherwise behaves like the
// simplest static host: a directory serves its index.html, and anything
// missing answers 404 with 404.html.
//
//   node scripts/serve-dist.mjs DIR PORT

import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';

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

/** The file a URL path maps to, or null when there is none inside the root. */
function fileFor(pathname) {
  let candidate;
  try {
    candidate = normalize(join(root, decodeURIComponent(pathname)));
  } catch {
    return null;
  }
  if (candidate !== root && !candidate.startsWith(root + sep)) return null;
  if (isFile(candidate)) return candidate;
  const index = join(candidate, 'index.html');
  return isFile(index) ? index : null;
}

// Files with no extension, such as /v1/healthz, are JSON on this site.
function send(res, status, file) {
  const type = TYPES[extname(file)] ?? (extname(file) === '' ? 'application/json; charset=utf-8' : 'application/octet-stream');
  res.writeHead(status, { 'content-type': type });
  createReadStream(file).pipe(res);
}

createServer((req, res) => {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');
  const file = fileFor(pathname);
  if (file) return send(res, 200, file);
  const notFound = join(root, '404.html');
  if (isFile(notFound)) return send(res, 404, notFound);
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('not found\n');
}).listen(port, '0.0.0.0', () => {
  console.log(`serving ${root} on 0.0.0.0:${port}`);
});
