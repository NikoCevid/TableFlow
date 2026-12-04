import pg from 'pg';
import { readMigrations } from '../migrations.ts';

/**
 * Test databases. Every suite gets its OWN freshly created database with all
 * migrations applied, so suites run in parallel and never see each other's
 * data. Append-only tables cannot be cleaned up, so "reset" always means
 * drop + create.
 *
 * Always a real PostgreSQL. Never mocks.
 */

const DEFAULT_OWNER_URL = 'postgresql://tableflow:tableflow@127.0.0.1:5432/tableflow';
const DEFAULT_APP_URL = 'postgresql://tableflow_app:tableflow_app@127.0.0.1:5432/tableflow';
const DEFAULT_WORKER_URL =
  'postgresql://tableflow_worker:tableflow_worker@127.0.0.1:5432/tableflow';
const TEST_DATABASE_PREFIX = 'tableflow_test_';

export interface TestDatabase {
  readonly name: string;
  /** Owner role connection string (bypasses RLS: fixtures, assertions). */
  readonly ownerUrl: string;
  /** Runtime role connection string (subject to RLS, least privilege). */
  readonly appUrl: string;
  /** Worker role connection string (no table privileges; worker_* functions only). */
  readonly workerUrl: string;
  readonly owner: pg.Pool;
  readonly app: pg.Pool;
  readonly worker: pg.Pool;
  /** Closes the pools and drops the database. */
  drop(): Promise<void>;
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

function baseUrls(): { owner: string; app: string; worker: string } {
  return {
    owner:
      process.env.TEST_DATABASE_OWNER_URL ??
      process.env.DATABASE_MIGRATION_URL ??
      DEFAULT_OWNER_URL,
    app: process.env.TEST_DATABASE_APP_URL ?? process.env.DATABASE_URL ?? DEFAULT_APP_URL,
    worker:
      process.env.TEST_DATABASE_WORKER_URL ?? process.env.WORKER_DATABASE_URL ?? DEFAULT_WORKER_URL,
  };
}

async function withAdmin<T>(ownerUrl: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: withDatabase(ownerUrl, 'postgres') });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * Drops a test database if it exists.
 *
 * A plain DROP comes first: PostgreSQL then waits (up to 5 s per attempt) for
 * sessions that are still on their way out. That matters because a backend
 * outlives its client socket by a few milliseconds, and `WITH (FORCE)` cannot
 * be the first choice: the owner role is not allowed to terminate sessions of
 * the runtime role ("permission denied to terminate process"), which made
 * teardown fail intermittently under parallel load.
 *
 * FORCE is the fallback for sessions that will not leave by themselves (a
 * `psql` left open on a leftover database). If a runtime-role connection has
 * really leaked, that last attempt fails loudly, which is what we want.
 */
async function dropDatabase(admin: pg.Client, database: string): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${database}"`);
      return;
    } catch {
      // still in use: try again, then force
    }
  }
  await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
}

export interface CreateTestDatabaseOptions {
  /**
   * Apply the migrations only up to this one (inclusive), by directory name:
   * the schema as it was at that point (A-208's drift test).
   */
  readonly upTo?: string;
}

/**
 * Drops (if present) and creates `tableflow_test_<name>`, then applies every
 * migration (or those up to `options.upTo`). `name` must be unique per test file.
 */
export async function createTestDatabase(
  name: string,
  options: CreateTestDatabaseOptions = {},
): Promise<TestDatabase> {
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) {
    throw new Error('Test database name must match /^[a-z][a-z0-9_]{0,40}$/');
  }
  const database = `${TEST_DATABASE_PREFIX}${name}`;
  const urls = baseUrls();

  await withAdmin(urls.owner, async (admin) => {
    // The name is validated above and always carries the test prefix, so this
    // can never touch a development or production database.
    await dropDatabase(admin, database);
    await admin.query(`CREATE DATABASE "${database}"`);
  });

  const ownerUrl = withDatabase(urls.owner, database);
  const appUrl = withDatabase(urls.app, database);
  const workerUrl = withDatabase(urls.worker, database);

  const migrator = new pg.Client({ connectionString: ownerUrl });
  await migrator.connect();
  try {
    const all = readMigrations();
    const { upTo } = options;
    if (upTo !== undefined && !all.some((migration) => migration.name === upTo)) {
      throw new Error(`No migration named ${upTo}`);
    }
    const migrations = upTo === undefined ? all : all.filter((migration) => migration.name <= upTo);
    for (const migration of migrations) {
      try {
        await migrator.query('BEGIN');
        await migrator.query(migration.sql);
        await migrator.query('COMMIT');
      } catch (error) {
        await migrator.query('ROLLBACK');
        throw new Error(`Migration ${migration.name} failed: ${(error as Error).message}`, {
          cause: error,
        });
      }
    }
  } finally {
    await migrator.end();
  }

  const owner = new pg.Pool({ connectionString: ownerUrl, max: 10 });
  const app = new pg.Pool({ connectionString: appUrl, max: 40 });
  const worker = new pg.Pool({ connectionString: workerUrl, max: 10 });
  // A pooled connection that errors while idle must not crash the test process.
  owner.on('error', () => undefined);
  app.on('error', () => undefined);
  worker.on('error', () => undefined);

  return {
    name: database,
    ownerUrl,
    appUrl,
    workerUrl,
    owner,
    app,
    worker,
    async drop() {
      await Promise.all([owner.end(), app.end(), worker.end()]);
      await withAdmin(urls.owner, (admin) => dropDatabase(admin, database));
    },
  };
}

export interface SqlContext {
  readonly venueId?: string | null;
  readonly userId?: string | null;
}

/**
 * Runs `fn` in one transaction on `pool` with the RLS context set, exactly as
 * withTenantContext() does for Prisma. Commits on success, rolls back on error.
 */
export async function inContext<T>(
  pool: pg.Pool,
  context: SqlContext,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('app.venue_id', $1, true), set_config('app.user_id', $2, true)`,
      [context.venueId ?? '', context.userId ?? ''],
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Runs `fn` in a transaction that is ALWAYS rolled back (for "must fail" probes). */
export async function inRolledBackContext<T>(
  pool: pg.Pool,
  context: SqlContext,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('app.venue_id', $1, true), set_config('app.user_id', $2, true)`,
      [context.venueId ?? '', context.userId ?? ''],
    );
    return await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/**
 * Awaits a statement that must be rejected by the database and returns its
 * SQLSTATE. Throws if the statement succeeds.
 */
export async function sqlStateOfRejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    throw error;
  }
  throw new Error('Expected the database to reject the statement, but it succeeded');
}
