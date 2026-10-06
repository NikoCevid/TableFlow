import { defineConfig } from 'vitest/config';

/**
 * Two projects:
 *  - unit:     pure logic, no I/O, runs anywhere;
 *  - database: integration tests against a REAL PostgreSQL 16 (never mocks).
 *              Every test file creates its own database, so files run in parallel.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['packages/{types,shared,config,validation}/src/**/*.test.ts'],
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
    ],
  },
});
