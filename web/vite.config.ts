import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

import { sync } from './scripts/sync-results.ts';
import { siteUrlFrom } from './src/origin.ts';

// The app is served by the coordinator daemon at the site root, next to the
// /v1 API, so asset URLs are absolute. Set DIBS_URL to the address of a
// running daemon to proxy the API to it during development. Without it the
// app sees the static /v1/healthz file and shows recorded runs, exactly as it
// does on a static host.
/** Public address of the site, used for canonical links and social cards. Set SITE_URL when deploying elsewhere. */
const SITE_URL = siteUrlFrom(process.env.SITE_URL);

const RESULTS_DIR = new URL('./public/data/results/', import.meta.url);
const RESULTS_INDEX = 'data/results/index.json';

/** Names of the result files that exist right now. */
function resultFiles(): string[] {
  try {
    return readdirSync(RESULTS_DIR)
      .filter((name) => name.endsWith('.json') && name !== 'index.json')
      .sort();
  } catch {
    return [];
  }
}

/**
 * Writes data/results/index.json: the list of result files that exist.
 *
 * The site asks for a result only when the list names it. Asking for a file
 * that might not be there would log a failed request in every visitor's
 * console, and a result that has not been produced yet is a normal state
 * here, not an error. Whoever produces a result only has to drop the file in
 * public/data/results/.
 */
function resultsIndex(): Plugin {
  const body = () => `${JSON.stringify({ files: resultFiles() })}\n`;
  return {
    name: 'dibs-results-index',
    configureServer(server) {
      server.middlewares.use(`/${RESULTS_INDEX}`, (_request, response) => {
        response.setHeader('Content-Type', 'application/json');
        response.end(body());
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: RESULTS_INDEX, source: body() });
    },
  };
}

/**
 * During development, copies ../results again whenever the page asks for the
 * list of measured files, so results produced while the dev server runs show
 * up on a reload. The build runs the same copy once (see package.json).
 */
function measuredResults(): Plugin {
  const resultsDir = fileURLToPath(new URL('../results/', import.meta.url));
  const outDir = fileURLToPath(new URL('./public/data/measured/', import.meta.url));
  return {
    name: 'dibs-measured-results',
    configureServer(server) {
      server.middlewares.use('/data/measured/index.json', (_request, _response, next) => {
        sync(resultsDir, outDir);
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [
    react(),
    resultsIndex(),
    measuredResults(),
    {
      name: 'dibs-site-url',
      transformIndexHtml: (html) => html.replaceAll('%SITE_URL%', SITE_URL),
    },
  ],
  base: '/',
  // The app links to the same public address the pages name as canonical.
  define: { 'import.meta.env.VITE_SITE_URL': JSON.stringify(SITE_URL) },
  server: {
    port: 5173,
    ...(process.env.DIBS_URL ? { proxy: { '/v1': { target: process.env.DIBS_URL, changeOrigin: true } } } : {}),
  },
  build: {
    target: 'es2023',
    sourcemap: false,
    assetsInlineLimit: 0,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
    // The suite is small. Three workers keep it from crowding a small machine.
    maxWorkers: 3,
  },
});
