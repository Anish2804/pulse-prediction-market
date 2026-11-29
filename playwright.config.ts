import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests run against the production build (vite preview), with the price feed forced
 * to simulated mode (?feed=sim) so runs are deterministic and need no external network.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  // Performance measurements are opt-in: PERF=1 npx playwright test --grep @perf --project=desktop
  ...(process.env.PERF || process.env.npm_lifecycle_event === 'perf' ? {} : { grepInvert: /@perf/ }),
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: 'http://localhost:4173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 } }, testIgnore: /(mobile|multiuser)\.spec\.ts/ },
    { name: 'mobile', use: { ...devices['Pixel 7'] }, testMatch: /mobile\.spec\.ts/ },
    // Server mode: real Node server + PostgreSQL (embedded) + a client build pointed at it.
    { name: 'multiuser', use: { ...devices['Desktop Chrome'], baseURL: 'http://localhost:4174' }, testMatch: /multiuser\.spec\.ts/ },
  ],
  webServer: [
    {
      command: 'npm run build && npm run preview',
      url: 'http://localhost:4173',
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
    },
    {
      command: 'npm run build:server && node dist-server/main.js',
      url: 'http://localhost:8788/healthz',
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
      env: {
        PORT: '8788',
        DATABASE_URL: process.env.DATABASE_URL_E2E ?? 'pglite:memory',
        PULSE_FEED: 'sim',
        PULSE_ALLOWED_ORIGINS: 'http://localhost:4174',
        PULSE_VERIFY_RECEIPTS: '0',
        // Liquidity-only bots: the two-trader test needs a resting order no bot will hit first.
        PULSE_SIM_TAKERS: '0',
        LOG_LEVEL: 'warn',
      },
    },
    {
      command: 'npx vite build --outDir dist-servermode && node scripts/serve-static.mjs dist-servermode 4174',
      url: 'http://localhost:4174',
      reuseExistingServer: !process.env.CI,
      timeout: 180_000,
      env: { VITE_PULSE_SERVER_URL: 'ws://localhost:8788/ws' },
    },
  ],
});
