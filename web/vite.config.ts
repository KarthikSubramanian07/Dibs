import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// The app is served by the coordinator daemon at the site root, next to the
// /v1 API, so asset URLs are absolute. In development the API is proxied to a
// local daemon when one is running; without it the app falls back to recorded
// runs, exactly as it does on a static host.
/** Public address of the site, used for canonical links and social cards. Set SITE_URL when deploying elsewhere. */
const SITE_URL = (process.env.SITE_URL ?? 'https://dibs.pages.dev').replace(/\/$/, '');

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'dibs-site-url',
      transformIndexHtml: (html) => html.replaceAll('%SITE_URL%', SITE_URL),
    },
  ],
  base: '/',
  server: {
    port: 5173,
    proxy: {
      '/v1': { target: process.env.DIBS_URL ?? 'http://127.0.0.1:7171', changeOrigin: true },
    },
  },
  build: {
    target: 'es2023',
    sourcemap: false,
    assetsInlineLimit: 0,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
  },
});
