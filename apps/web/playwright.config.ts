import { defineConfig, devices } from '@playwright/test';
import { API, PORTS, REPOSITORY_ROOT, WEB_ORIGIN, e2eEnv } from './e2e/env.ts';

/**
 * End-to-end: the real web app (production build), the real API and the real
 * worker, on a fresh database (`pnpm e2e` runs e2e/prepare.ts first) and a
 * real Redis. Nothing is mocked.
 */
const env = e2eEnv();
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
// E2E_NEXT_DEV=1 runs against `next dev` (React StrictMode double effects,
// development checks) instead of the production build.
const nextDev = process.env.E2E_NEXT_DEV === '1';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: process.env.CI !== undefined,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI === undefined ? 'list' : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: WEB_ORIGIN,
    locale: 'hr-HR',
    timezoneId: 'Europe/Zagreb',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      // Staff: tablet first.
      name: 'tablet',
      testIgnore: /(guest|admin)\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1180, height: 820 },
        hasTouch: true,
        ...(executablePath === undefined ? {} : { launchOptions: { executablePath } }),
      },
    },
    {
      // Administration: desktop first.
      name: 'desktop',
      testMatch: /admin\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        ...(executablePath === undefined ? {} : { launchOptions: { executablePath } }),
      },
    },
    {
      // Guests: a phone.
      name: 'phone',
      testMatch: /guest\.spec\.ts/,
      use: {
        ...devices['Pixel 7'],
        ...(executablePath === undefined ? {} : { launchOptions: { executablePath } }),
      },
    },
  ],
  webServer: [
    {
      command: 'pnpm --filter @tableflow/api start',
      cwd: REPOSITORY_ROOT,
      env,
      url: `${API}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: 'pnpm --filter @tableflow/worker start',
      cwd: REPOSITORY_ROOT,
      env,
      url: `http://localhost:${String(PORTS.worker)}/ready`,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: nextDev
        ? `pnpm exec next dev --port ${String(PORTS.web)}`
        : `pnpm build && pnpm exec next start --port ${String(PORTS.web)}`,
      env,
      url: `${WEB_ORIGIN}/login`,
      reuseExistingServer: false,
      timeout: 240_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
