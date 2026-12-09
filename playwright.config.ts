import { defineConfig } from '@playwright/test';

/**
 * Browser end-to-end tests. Runs its own server (fresh in-memory DB, short rounds) and web
 * app on separate ports, so it never touches your dev servers or dev database.
 * Locally it drives the installed Microsoft Edge; CI installs Playwright's Chromium.
 */
const SERVER_PORT = 3101;
const WEB_PORT = 5174;
const WEB_URL = `http://localhost:${WEB_PORT}`;

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: WEB_URL,
    ...(process.env.CI ? {} : { channel: 'msedge' }),
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'pnpm --filter @rps/server start',
      url: `http://127.0.0.1:${SERVER_PORT}/api/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        PORT: String(SERVER_PORT),
        DATABASE_URL: 'pglite:memory',
        WEB_ORIGIN: WEB_URL,
        AUTH_RATE_LIMIT_PER_MIN: '1000',
        LOG_LEVEL: 'warn',
        RPS_ROUND_MS: '3000',
        RPS_INTRO_MS: '300',
        RPS_REVEAL_MS: '800',
      },
    },
    {
      command: `pnpm --filter @rps/web exec vite --port ${WEB_PORT} --strictPort`,
      url: WEB_URL,
      reuseExistingServer: false,
      timeout: 60_000,
      env: { RPS_SERVER_URL: `http://127.0.0.1:${SERVER_PORT}` },
    },
  ],
});
