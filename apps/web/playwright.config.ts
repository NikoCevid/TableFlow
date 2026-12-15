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
// E2E_ARTIFACTS=1 runs the PACKAGED services instead (what the container
// images ship: bundles, production node_modules, the standalone web server),
// built beforehand by `pnpm e2e:artifacts` (scripts/package-service.sh).
const artifacts = process.env.E2E_ARTIFACTS === '1';
const artifact = (name: string) => `${REPOSITORY_ROOT}.artifacts/${name}`;

export default defineConfig({
  testDir: './e2e',
  // `next dev` only: every page compiled once, in parallel, before the first test.
  globalSetup: './e2e/warm-up.ts',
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
      testIgnore:
        /(a2(1[2345689]|2[01235])(-db|-c|-b)?|guest|admin|floor-plan|board-plan|plan-journey|onboarding-journey|redesign-shots|guide-shots|platform-(console|staff|wizard|catalog))\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1180, height: 820 },
        hasTouch: true,
        ...(executablePath === undefined ? {} : { launchOptions: { executablePath } }),
      },
    },
    {
      // The floor plan editor: on a tablet, by finger (A-183).
      name: 'floor-plan',
      testMatch: /floor-plan\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
        hasTouch: true,
        ...(executablePath === undefined ? {} : { launchOptions: { executablePath } }),
      },
    },
    {
      // The board by tables (A-187) and the whole evening (phase d), on the plan
      // the floor plan spec published.
      name: 'board-plan',
      testMatch: /(board-plan|plan-journey)\.spec\.ts/,
      dependencies: ['floor-plan'],
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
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
    {
      // The platform console (A-188): desktop first, at 1280x800 for its
      // screenshots, after the plan specs so the demo venue has a published plan.
      name: 'console',
      testMatch: /(platform-(console|staff|wizard|catalog)|onboarding-journey)\.spec\.ts/,
      dependencies: ['board-plan'],
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
        ...(executablePath === undefined ? {} : { launchOptions: { executablePath } }),
      },
    },
    {
      // A-212 part A: the platform's home, tables in bulk, product pictures, the
      // chime of a new order; last, on what the other specs left. With
      // --no-deps it runs alone on a fresh seed (its before/after screenshots).
      name: 'a212',
      testMatch: /a2(1[2345689]|2[01235])(-db|-c|-b)?\.spec\.ts/,
      dependencies: ['console'],
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
        ...(executablePath === undefined ? {} : { launchOptions: { executablePath } }),
      },
    },
    {
      // Before/after screenshots of the redesign (A-191): skipped unless
      // REDESIGN_SHOTS is set; last, on the data the other specs left. The
      // pictures of the printed guides (A-218) likewise: GUIDE_SHOTS.
      name: 'shots',
      testMatch: /(redesign|guide)-shots\.spec\.ts/,
      dependencies: ['console'],
      use: {
        ...devices['Desktop Chrome'],
        ...(executablePath === undefined ? {} : { launchOptions: { executablePath } }),
      },
    },
  ],
  webServer: [
    {
      command: artifacts
        ? 'node --enable-source-maps dist/main.mjs'
        : 'pnpm --filter @tableflow/api start',
      cwd: artifacts ? artifact('api') : REPOSITORY_ROOT,
      env: artifacts ? { ...env, NODE_ENV: 'production' } : env,
      url: `${API}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: artifacts
        ? 'node --enable-source-maps dist/main.mjs'
        : 'pnpm --filter @tableflow/worker start',
      cwd: artifacts ? artifact('worker') : REPOSITORY_ROOT,
      env: artifacts ? { ...env, NODE_ENV: 'production' } : env,
      url: `http://localhost:${String(PORTS.worker)}/ready`,
      reuseExistingServer: false,
      timeout: 60_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: artifacts
        ? 'node apps/web/server.js'
        : nextDev
          ? `pnpm exec next dev --port ${String(PORTS.web)}`
          : `pnpm build && pnpm exec next start --port ${String(PORTS.web)}`,
      ...(artifacts ? { cwd: artifact('web') } : {}),
      env: artifacts
        ? { ...env, NODE_ENV: 'production', PORT: String(PORTS.web), HOSTNAME: 'localhost' }
        : env,
      url: `${WEB_ORIGIN}/login`,
      reuseExistingServer: false,
      timeout: 240_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  ],
});
