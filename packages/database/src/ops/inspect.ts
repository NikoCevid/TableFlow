import type pg from 'pg';
import { readMigrations } from '../migrations.ts';

/**
 * Operational checks of a TableFlow database (phase 12): after migrations,
 * after a restore (backup drill, disaster recovery), or any time an operator
 * wants to know that a database is what the code expects. Runs as the OWNER
 * role (it reads catalog data and every table, bypassing RLS by ownership).
 *
 * It only reads. Every finding names a table, a role or a migration, never a
 * row's content, so the report can be pasted into a ticket.
 */

export type Queryable = Pick<pg.ClientBase, 'query'>;

/** Runtime roles whose attributes the security model depends on (docs/DATABASE.md). */
export const RUNTIME_ROLES = ['tableflow_app', 'tableflow_worker'] as const;

/**
 * Tables whose rows are deleted by design (cleanup jobs, expiry), so a count
 * taken earlier is not expected to match a restore exactly.
 */
export const VOLATILE_TABLES = new Set([
  'guest_sessions',
  'idempotency_keys',
  'outbox_events',
  'password_reset_tokens',
  'user_sessions',
  // Recomputed (deleted and written again) by the analytics job.
  'analytics_dirty_days',
  'analytics_daily',
  'analytics_hourly',
  'analytics_products',
]);

export interface Finding {
  readonly check: 'migrations' | 'roles' | 'rls' | 'integrity' | 'counts';
  readonly message: string;
}

export interface DatabaseSnapshot {
  /** Taken at (database clock, ISO 8601). Rows created after it are not counted. */
  readonly asOf: string;
  /** Rows per table created at or before `asOf` (tables without created_at: all rows). */
  readonly counts: Readonly<Record<string, number>>;
  /** Tables without created_at: counted in full, so a later copy may have more. */
  readonly undated?: readonly string[];
}

export interface InspectionReport {
  readonly ok: boolean;
  readonly migrationHistory: 'prisma' | 'offline' | 'none';
  readonly migrationsApplied: number;
  readonly migrationsExpected: number;
  readonly findings: readonly Finding[];
  readonly snapshot: DatabaseSnapshot;
}

async function migrationFindings(
  db: Queryable,
  findings: Finding[],
): Promise<{ history: InspectionReport['migrationHistory']; applied: number }> {
  const expected = readMigrations().map((migration) => migration.name);
  const tables = await db.query<{ prisma: boolean; offline: boolean }>(
    `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS prisma,
            to_regclass('tableflow_offline.applied_migrations') IS NOT NULL AS offline`,
  );
  const { prisma = false, offline = false } = tables.rows[0] ?? {};
  let history: InspectionReport['migrationHistory'] = 'none';
  let applied: string[] = [];
  if (prisma) {
    history = 'prisma';
    const failed = await db.query<{ migration_name: string }>(
      `SELECT migration_name FROM _prisma_migrations
        WHERE finished_at IS NULL AND rolled_back_at IS NULL ORDER BY migration_name`,
    );
    for (const row of failed.rows) {
      findings.push({
        check: 'migrations',
        message: `migration ${row.migration_name} started but did not finish (resolve before deploying)`,
      });
    }
    applied = (
      await db.query<{ migration_name: string }>(
        `SELECT migration_name FROM _prisma_migrations
          WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`,
      )
    ).rows.map((row) => row.migration_name);
  } else if (offline) {
    history = 'offline';
    applied = (
      await db.query<{ name: string }>(
        `SELECT name FROM tableflow_offline.applied_migrations ORDER BY name`,
      )
    ).rows.map((row) => row.name);
  } else {
    findings.push({ check: 'migrations', message: 'no migration history table' });
  }
  if (history !== 'none') {
    const done = new Set(applied);
    for (const name of expected) {
      if (!done.has(name)) findings.push({ check: 'migrations', message: `${name} not applied` });
    }
    const known = new Set(expected);
    for (const name of applied) {
      if (!known.has(name)) {
        findings.push({
          check: 'migrations',
          message: `${name} is applied but not in this release (database is newer than the code)`,
        });
      }
    }
  }
  return { history, applied: applied.length };
}

async function roleFindings(db: Queryable, findings: Finding[]): Promise<void> {
  const roles = await db.query<{
    rolname: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreaterole: boolean;
    rolcreatedb: boolean;
  }>(
    `SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb
       FROM pg_roles WHERE rolname = ANY($1::text[])`,
    [[...RUNTIME_ROLES]],
  );
  const found = new Map(roles.rows.map((row) => [row.rolname, row]));
  for (const name of RUNTIME_ROLES) {
    const role = found.get(name);
    if (role === undefined) {
      findings.push({ check: 'roles', message: `role ${name} does not exist` });
      continue;
    }
    for (const [attribute, value] of [
      ['SUPERUSER', role.rolsuper],
      ['BYPASSRLS', role.rolbypassrls],
      ['CREATEROLE', role.rolcreaterole],
      ['CREATEDB', role.rolcreatedb],
    ] as const) {
      if (value) findings.push({ check: 'roles', message: `role ${name} has ${attribute}` });
    }
  }
  const owned = await db.query<{ table_name: string; owner: string }>(
    `SELECT c.relname AS table_name, pg_get_userbyid(c.relowner) AS owner
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND pg_get_userbyid(c.relowner) = ANY($1::text[])`,
    [[...RUNTIME_ROLES]],
  );
  for (const row of owned.rows) {
    findings.push({
      check: 'roles',
      message: `table ${row.table_name} is owned by ${row.owner} (a runtime role must not own tables)`,
    });
  }
  const me = await db.query<{ rolsuper: boolean }>(
    `SELECT rolsuper FROM pg_roles WHERE rolname = current_user`,
  );
  if (me.rows[0]?.rolsuper === true) {
    findings.push({
      check: 'roles',
      message: 'connected as a superuser: run operations as the owner role (tableflow)',
    });
  }
}

async function rlsFindings(db: Queryable, findings: Finding[]): Promise<void> {
  // Every table with a venue_id is a tenant table and must have RLS with a policy.
  const tables = await db.query<{ table_name: string; rls: boolean; policies: string }>(
    `SELECT c.relname AS table_name, c.relrowsecurity AS rls,
            (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)::text AS policies
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = c.oid AND a.attname = 'venue_id' AND NOT a.attisdropped)
      ORDER BY 1`,
  );
  if (tables.rows.length === 0) {
    findings.push({ check: 'rls', message: 'no tenant tables found (wrong database?)' });
  }
  for (const row of tables.rows) {
    if (!row.rls) {
      findings.push({ check: 'rls', message: `row level security is off on ${row.table_name}` });
    } else if (row.policies === '0') {
      findings.push({ check: 'rls', message: `${row.table_name} has no policy` });
    }
  }
}

async function integrityFindings(db: Queryable, findings: Finding[]): Promise<void> {
  const checks: readonly (readonly [string, string])[] = [
    [
      'order numbers have a gap or a duplicate within a business day',
      `SELECT count(*)::text AS n FROM (
         SELECT 1 FROM orders GROUP BY venue_id, business_date
         HAVING max(number) <> count(*) OR count(DISTINCT number) <> count(*)) AS g`,
    ],
    [
      'an order total differs from the sum of its lines',
      `SELECT count(*)::text AS n FROM orders o
        WHERE o.total_gross <> (SELECT COALESCE(sum(i.line_total_gross), 0)
                                  FROM order_items i WHERE i.order_id = o.id)`,
    ],
    [
      'an order has no status history',
      `SELECT count(*)::text AS n FROM orders o
        WHERE NOT EXISTS (SELECT 1 FROM order_status_history h WHERE h.order_id = o.id)`,
    ],
    [
      'an order number counter is behind its orders',
      `SELECT count(*)::text AS n FROM (
         SELECT o.venue_id, o.business_date, max(o.number) AS top FROM orders o
          GROUP BY o.venue_id, o.business_date) AS m
        LEFT JOIN order_number_counters c
          ON c.venue_id = m.venue_id AND c.business_date = m.business_date
        WHERE c.last_number IS NULL OR c.last_number < m.top`,
    ],
    [
      'an event counter is behind the outbox',
      `SELECT count(*)::text AS n FROM (
         SELECT venue_id, max(seq) AS top FROM outbox_events GROUP BY venue_id) AS m
        LEFT JOIN venue_event_counters c ON c.venue_id = m.venue_id
        WHERE c.last_seq IS NULL OR c.last_seq < m.top`,
    ],
  ];
  for (const [message, sql] of checks) {
    const count = Number((await db.query<{ n: string }>(sql)).rows[0]?.n ?? '0');
    if (count > 0) findings.push({ check: 'integrity', message: `${message} (${String(count)})` });
  }
}

/** Row counts per public table, of rows created at or before `asOf`. */
async function snapshot(db: Queryable, asOf?: string): Promise<DatabaseSnapshot> {
  const at =
    asOf ??
    (await db.query<{ now: Date }>(`SELECT now() AS now`)).rows[0]?.now.toISOString() ??
    new Date().toISOString();
  const tables = await db.query<{ table_name: string; has_created_at: boolean }>(
    `SELECT c.relname AS table_name,
            EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                       AND a.attname = 'created_at' AND NOT a.attisdropped) AS has_created_at
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> '_prisma_migrations'
      ORDER BY 1`,
  );
  const counts: Record<string, number> = {};
  const undated: string[] = [];
  for (const { table_name: table, has_created_at: dated } of tables.rows) {
    if (!dated) undated.push(table);
    // Names come from the catalog (not input); quoted all the same.
    const quoted = `"${table.replaceAll('"', '""')}"`;
    const result = await db.query<{ n: string }>(
      dated
        ? `SELECT count(*)::text AS n FROM ${quoted} WHERE created_at <= $1`
        : `SELECT count(*)::text AS n FROM ${quoted}`,
      dated ? [at] : [],
    );
    counts[table] = Number(result.rows[0]?.n ?? '0');
  }
  return { asOf: at, counts, undated };
}

/**
 * Compares a snapshot taken on the source (at `before.asOf`) with the same
 * counts on a restored copy:
 *  - rows created up to `asOf` must all be there, no more and no fewer;
 *  - tables that delete rows by design may have fewer (never more);
 *  - tables without created_at may have more (written after `asOf`), never fewer.
 */
export function compareSnapshots(before: DatabaseSnapshot, after: DatabaseSnapshot): Finding[] {
  const findings: Finding[] = [];
  const undated = new Set(before.undated ?? []);
  for (const [table, expected] of Object.entries(before.counts)) {
    const actual = after.counts[table];
    const wrong = VOLATILE_TABLES.has(table)
      ? (actual ?? 0) > expected
      : undated.has(table)
        ? (actual ?? 0) < expected
        : actual !== expected;
    if (actual === undefined) {
      findings.push({ check: 'counts', message: `table ${table} is missing` });
    } else if (wrong) {
      findings.push({
        check: 'counts',
        message: `${table}: ${String(actual)} rows, expected ${String(expected)}`,
      });
    }
  }
  return findings;
}

export async function inspectDatabase(
  db: Queryable,
  options: { readonly compareWith?: DatabaseSnapshot } = {},
): Promise<InspectionReport> {
  const findings: Finding[] = [];
  const migrations = await migrationFindings(db, findings);
  await roleFindings(db, findings);
  await rlsFindings(db, findings);
  await integrityFindings(db, findings);
  const counts = await snapshot(db, options.compareWith?.asOf);
  if (options.compareWith !== undefined) {
    findings.push(...compareSnapshots(options.compareWith, counts));
  }
  return {
    ok: findings.length === 0,
    migrationHistory: migrations.history,
    migrationsApplied: migrations.applied,
    migrationsExpected: readMigrations().length,
    findings,
    snapshot: counts,
  };
}
