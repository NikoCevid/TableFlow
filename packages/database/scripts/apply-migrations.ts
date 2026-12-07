import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadToolingEnv } from '@tableflow/config';
import pg from 'pg';
import { readMigrations } from '../src/migrations.ts';
import { convertRetiredRoles, describeRetiredRoles } from '../src/ops/retired-roles.ts';

/**
 * `pnpm db:migrate:offline` - applies the SQL migrations WITHOUT the Prisma
 * schema engine and records them in a small bookkeeping table.
 *
 * DEVELOPMENT AND TEST ONLY. It exists for environments where the engine
 * binary cannot be downloaded (sandboxes, restricted networks). Staging and
 * production always use `prisma migrate deploy` (`pnpm db:migrate`), which
 * maintains the real `_prisma_migrations` history. Do not mix the two on one
 * database.
 */
async function main(): Promise<void> {
  const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));
  if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

  const env = loadToolingEnv();
  if (env.appEnv !== 'development' && env.appEnv !== 'test') {
    throw new Error(
      `Refusing to run: APP_ENV is "${env.appEnv}". Use "pnpm db:migrate" (prisma migrate deploy).`,
    );
  }

  const client = new pg.Client({ connectionString: env.databaseMigrationUrl });
  await client.connect();
  try {
    const prismaHistory = await client.query<{ exists: boolean }>(
      `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS exists`,
    );
    if (prismaHistory.rows[0]?.exists === true) {
      throw new Error('This database is managed by prisma migrate. Use "pnpm db:migrate" instead.');
    }

    await client.query(`CREATE SCHEMA IF NOT EXISTS tableflow_offline`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS tableflow_offline.applied_migrations (
         name text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const applied = await client.query<{ name: string }>(
      `SELECT name FROM tableflow_offline.applied_migrations`,
    );
    const done = new Set(applied.rows.map((row) => row.name));

    // A-213: MANAGER and KITCHEN become WAITER before the migration that removes them.
    const line = describeRetiredRoles(await convertRetiredRoles(client, env.appEnv), env.appEnv);
    if (line !== null) console.log(line);

    for (const migration of readMigrations()) {
      if (done.has(migration.name)) {
        console.log(`= ${migration.name} (already applied)`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query(`INSERT INTO tableflow_offline.applied_migrations (name) VALUES ($1)`, [
          migration.name,
        ]);
        await client.query('COMMIT');
        console.log(`+ ${migration.name}`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${migration.name} failed: ${(error as Error).message}`, {
          cause: error,
        });
      }
    }
  } finally {
    await client.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Migration failed');
  process.exitCode = 1;
});
