import { defineConfig } from 'vitest/config';

/**
 * Five projects:
 *  - unit:     pure logic, no I/O, runs anywhere;
 *  - web:      the web app's client-side logic (board state, sync, navigation);
 *  - database: integration tests against a REAL PostgreSQL 16 (never mocks).
 *              Every test file creates its own database, so files run in parallel.
 *  - api:      the real NestJS application over HTTP (supertest) against a real
 *              PostgreSQL, as the runtime database role.
 *  - worker:   the worker against a real PostgreSQL (as the worker role) and a
 *              real Redis; tests that need Redis are skipped when none is reachable.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: [
            'packages/{types,shared,config,validation,api-client}/src/**/*.test.ts',
            'scripts/**/*.test.ts',
          ],
        },
      },
      {
        test: {
          name: 'web',
          environment: 'node',
          include: ['apps/web/src/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'database',
          environment: 'node',
          include: ['packages/database/**/*.test.ts'],
          exclude: ['**/node_modules/**', 'packages/database/src/generated/**'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'api',
          environment: 'node',
          include: ['apps/api/**/*.test.ts'],
          exclude: ['**/node_modules/**'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        test: {
          name: 'worker',
          environment: 'node',
          include: ['apps/worker/**/*.test.ts'],
          exclude: ['**/node_modules/**'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
