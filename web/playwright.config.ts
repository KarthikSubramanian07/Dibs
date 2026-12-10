import { defineConfig, devices } from '@playwright/test';

const PORT = 4175;

/**
 * The browser tests run against the built site, served by the plain static
 * server with no rewrite rules: the same conditions as a static host.
 * Chromium only, two workers, to stay light on a small machine.
 */
export default defineConfig({
  testDir: 'tests',
  fullyParallel: true,
  workers: 2,
  forbidOnly: !!process.env['CI'],
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    // Views that replay a run open on a fixed moment, and nothing moves, so assertions do not race the clock.
    reducedMotion: 'reduce',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 } } }],
  webServer: {
    command: `pnpm build && node scripts/serve-static.ts dist --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}/v1/healthz`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
