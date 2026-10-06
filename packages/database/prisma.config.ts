import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'prisma/config';

// Prisma 7 no longer loads .env files. Load the repository root .env when it
// exists (local development); CI and deployments provide real variables.
const rootEnv = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

/**
 * Migrations always run as the OWNER role (DATABASE_MIGRATION_URL), never as
 * the runtime role. `prisma validate` and `prisma generate` need no database,
 * so a missing URL must not break them: fall back to an unusable placeholder.
 */
const migrationUrl =
  process.env.DATABASE_MIGRATION_URL ?? 'postgresql://unset:unset@127.0.0.1:1/unset';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    url: migrationUrl,
    ...(process.env.SHADOW_DATABASE_URL === undefined
      ? {}
      : { shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL }),
  },
});
