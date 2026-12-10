import { defineConfig, devices } from '@playwright/test';

const PORT = 4177;

/**
 * The live browser tests: the built site served by a real `simon house`,
 * with its scripted bots claiming and landing as the tests run. Run with
 * `pnpm e2e:house`. See scripts/house-server.ts for the binaries it needs.
 */
export default defineConfig({
  testDir: 'tests/house',
  testMatch: '**/*.house.ts',
  workers: 1,
  reporter: [['list']],
  timeout: 120_000,
  use: { baseURL: `http://127.0.0.1:${PORT}` },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 720 } } }],
  webServer: {
    command: `pnpm build && node scripts/house-server.ts --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}/v1/house`,
    reuseExistingServer: false,
    timeout: 240_000,
  },
});
