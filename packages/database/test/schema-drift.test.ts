import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ACCEPTANCE_MODES,
  ACTOR_TYPES,
  FLOOR_PLAN_REVISION_KINDS,
  FLOOR_PLAN_STATES,
  GUEST_SESSION_STATUSES,
  LOCATION_OUTCOMES,
  MEDIA_STATUSES,
  MEMBER_STATUSES,
  MFA_FACTOR_TYPES,
  ORDER_STATUSES,
  QR_STATUSES,
  ROLES,
  USER_STATUSES,
  VENUE_STATUSES,
} from '@tableflow/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDatabase, createTestDatabase } from '../src/testing/index.ts';
import {
  type ExpectedDefault,
  type ExpectedSchema,
  normalisePredicate,
  parsePrismaSchema,
} from './support/prisma-schema.ts';

/**
 * Offline replacement for `prisma migrate diff --from-migrations --to-schema`.
 *
 * The migrations are written by hand whenever the Prisma schema engine cannot
 * be downloaded. This suite applies them to a real database and compares the
 * result with what schema.prisma describes: tables, columns, types,
 * nullability, defaults, enums, primary keys, indexes (including partial
 * ones) and foreign keys, using Prisma's naming conventions. CI additionally
 * runs the real `prisma migrate diff --exit-code`.
 */

const schemaPath = fileURLToPath(new URL('../prisma/schema.prisma', import.meta.url));

let db: TestDatabase;
let expected: ExpectedSchema;

beforeAll(async () => {
  db = await createTestDatabase('drift');
  expected = parsePrismaSchema(readFileSync(schemaPath, 'utf8'));
});

afterAll(async () => {
  await db.drop();
});

function defaultMatches(expectedDefault: ExpectedDefault, actual: string | null): boolean {
  switch (expectedDefault.kind) {
    case 'none':
      return actual === null;
    case 'now':
      return actual === 'CURRENT_TIMESTAMP';
    case 'literal':
      return actual === expectedDefault.sql;
    case 'string':
      return (
        actual !== null &&
        new RegExp(`^'${expectedDefault.value}'::(text|bpchar|character varying)$`).test(actual)
      );
    case 'enum':
      return actual === `'${expectedDefault.value}'::${expectedDefault.enumName}`;
  }
}

describe('parser sanity', () => {
  it('found every model and enum of the Lite schema (41 tables)', () => {
    expect(expected.tables.map((table) => table.name).sort()).toEqual([
      'analytics_daily',
      'analytics_dirty_days',
      'analytics_hourly',
      'analytics_products',
      'audit_logs',
      'catalog_categories',
      'catalog_images',
      'catalog_items',
      'categories',
      'floor_plan_revision_tables',
      'floor_plan_revisions',
      'floor_plans',
      'guest_sessions',
      'idempotency_keys',
      'media_assets',
      'menu_versions',
      'mfa_factors',
      'mfa_recovery_codes',
      'modifier_groups',
      'modifiers',
      'order_escalations',
      'order_item_modifiers',
      'order_item_notes',
      'order_items',
      'order_number_counters',
      'order_status_history',
      'orders',
      'outbox_events',
      'password_reset_tokens',
      'product_modifier_groups',
      'products',
      'qr_codes',
      'security_notifications',
      'tables',
      'user_credentials',
      'user_sessions',
      'users',
      'venue_event_counters',
      'venue_invitations',
      'venue_members',
      'venues',
    ]);
    expect(expected.enums).toHaveLength(14);
    expect(expected.previewFeatures).toContain('partialIndexes');
  });

  it('no generated identifier exceeds the PostgreSQL limit of 63 bytes', () => {
    const names = expected.tables.flatMap((table) => [
      table.name,
      table.primaryKey.name,
      ...table.indexes.map((index) => index.name),
      ...table.foreignKeys.map((key) => key.name),
      ...table.columns.map((column) => column.name),
    ]);
    expect(names.filter((name) => Buffer.byteLength(name) > 63)).toEqual([]);
    expect(
      new Set(
        names.filter(
          (name) => name.endsWith('_idx') || name.endsWith('_key') || name.endsWith('_fkey'),
        ),
      ).size,
    ).toBe(
      names.filter(
        (name) => name.endsWith('_idx') || name.endsWith('_key') || name.endsWith('_fkey'),
      ).length,
    );
  });
});

describe('schema.prisma conventions', () => {
  it('every id and foreign key column is a native uuid', () => {
    const offenders = expected.tables.flatMap((table) =>
      table.columns
        .filter(
          (column) =>
            (column.name === 'id' || column.name.endsWith('_id')) && column.type !== 'uuid',
        )
        .map((column) => `${table.name}.${column.name}:${column.type}`),
    );
    // request_id is a correlation id supplied by clients/proxies, not a UUID key.
    expect(offenders).toEqual(['audit_logs.request_id:text']);
  });

  it('every timestamp is timestamptz(3) and there is no float or decimal column', () => {
    const allowed = new Set([
      'uuid',
      'text',
      'integer',
      'bigint',
      'boolean',
      'jsonb',
      'date',
      'timestamp(3) with time zone',
      'character(2)',
      'character(3)',
      'character(11)',
      'character(64)',
      'character varying(8)',
      ...expected.enums.map((entry) => entry.name),
      // A membership's roles (A-213 B16).
      'member_role[]',
      // The venue's own position, degrees (A-213 B15). Never money: see below.
      'double precision',
    ]);
    const offenders = expected.tables.flatMap((table) =>
      table.columns
        .filter((column) => !allowed.has(column.type))
        .map((column) => `${table.name}.${column.name}:${column.type}`),
    );
    expect(offenders).toEqual([]);
  });

  it('money columns are integers', () => {
    const money = expected.tables.flatMap((table) =>
      table.columns
        // The day of a base price (A-225) is a date, not an amount.
        .filter((column) => /(_gross|price|total)/.test(column.name) && column.type !== 'date')
        .map((column) => `${table.name}.${column.name}:${column.type}`),
    );
    expect(money).toEqual([
      'products.price_gross:integer',
      'products.base_price_gross:integer',
      'modifiers.price_delta_gross:integer',
      'orders.total_gross:integer',
      'order_items.unit_price_gross:integer',
      'order_items.modifiers_total_gross:integer',
      'order_items.line_total_gross:integer',
      'order_item_modifiers.price_delta_gross:integer',
      // Sums over many orders (analytics): still integer minor units, wider.
      'analytics_daily.total_gross:bigint',
      'analytics_products.total_gross:bigint',
    ]);
  });

  it('there is no per-product currency: only venues, the order snapshot and its daily sums carry one', () => {
    const currency = expected.tables.flatMap((table) =>
      table.columns
        .filter((column) => column.name.includes('currency'))
        .map((column) => `${table.name}.${column.name}`),
    );
    expect(currency).toEqual(['venues.currency', 'orders.currency', 'analytics_daily.currency']);
  });

  it('every foreign key is RESTRICT / RESTRICT', () => {
    const offenders = expected.tables.flatMap((table) =>
      table.foreignKeys
        .filter((key) => key.onDelete !== 'RESTRICT' || key.onUpdate !== 'RESTRICT')
        .map((key) => key.name),
    );
    expect(offenders).toEqual([]);
  });

  it('children reference tenant-scoped parents with a composite key that starts with venue_id', () => {
    // The platform's catalogue (A-194) belongs to no venue: a product points
    // at its catalogue origin by id, as at a user.
    const global = new Set([
      'users',
      'venues',
      'catalog_categories',
      'catalog_images',
      'catalog_items',
    ]);
    const offenders = expected.tables.flatMap((table) =>
      table.foreignKeys
        .filter((key) => !global.has(key.referencedTable))
        .filter(
          (key) =>
            // (venue_id, id), or a wider key that additionally pins the row to
            // its parent, e.g. a guest session's code to the session's table.
            !(
              key.columns[0] === 'venue_id' &&
              key.referencedColumns[0] === 'venue_id' &&
              key.referencedColumns.at(-1) === 'id' &&
              key.columns.length === key.referencedColumns.length
            ),
        )
        .map((key) => key.name),
    );
    expect(offenders).toEqual([]);
  });

  it('the soft-delete column exists exactly where the specification says (plus the detachable product link)', () => {
    const softDeleted = expected.tables
      .filter((table) => table.columns.some((column) => column.name === 'deleted_at'))
      .map((table) => table.name)
      .sort();
    expect(softDeleted).toEqual([
      'catalog_categories', // A-194: soft delete only, never DELETE
      'catalog_images',
      'catalog_items',
      'categories',
      'floor_plans',
      'media_assets',
      'modifier_groups',
      'modifiers',
      'product_modifier_groups', // DECISIONS.md A-07
      'products',
      'tables',
      'users',
      'venue_members',
    ]);
  });

  it('Prisma enums are identical to the TypeScript domain enums', () => {
    const byName = Object.fromEntries(expected.enums.map((entry) => [entry.name, entry.values]));
    expect(byName).toEqual({
      user_status: [...USER_STATUSES],
      venue_status: [...VENUE_STATUSES],
      acceptance_mode: [...ACCEPTANCE_MODES],
      member_role: [...ROLES],
      member_status: [...MEMBER_STATUSES],
      qr_status: [...QR_STATUSES],
      guest_session_status: [...GUEST_SESSION_STATUSES],
      location_outcome: [...LOCATION_OUTCOMES],
      media_status: [...MEDIA_STATUSES],
      order_status: [...ORDER_STATUSES],
      actor_type: [...ACTOR_TYPES],
      mfa_factor_type: [...MFA_FACTOR_TYPES],
      floor_plan_state: [...FLOOR_PLAN_STATES],
      floor_plan_revision_kind: [...FLOOR_PLAN_REVISION_KINDS],
    });
  });
});

describe('the migrated database matches schema.prisma', () => {
  it('has exactly the modelled tables', async () => {
    const result = await db.owner.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY 1`,
    );
    expect(result.rows.map((row) => row.name)).toEqual(
      expected.tables.map((table) => table.name).sort(),
    );
  });

  it('has exactly the modelled enums, with labels in the same order', async () => {
    const result = await db.owner.query<{ name: string; labels: string[] }>(`
      SELECT t.typname AS name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
      FROM pg_type t
      JOIN pg_enum e ON e.enumtypid = t.oid
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public'
      GROUP BY t.typname`);
    const actual = Object.fromEntries(result.rows.map((row) => [row.name, row.labels]));
    expect(actual).toEqual(
      Object.fromEntries(expected.enums.map((entry) => [entry.name, [...entry.values]])),
    );
  });

  it('every table has exactly the modelled columns: name, order, type, nullability, default', async () => {
    const result = await db.owner.query<{
      table: string;
      column: string;
      type: string;
      nullable: boolean;
      default: string | null;
      generated: string;
      identity: string;
    }>(`
      SELECT c.relname AS table, a.attname AS column,
             format_type(a.atttypid, a.atttypmod) AS type,
             NOT a.attnotnull AS nullable,
             pg_get_expr(d.adbin, d.adrelid) AS default,
             a.attgenerated AS generated, a.attidentity AS identity
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum`);

    const problems: string[] = [];
    for (const table of expected.tables) {
      const actual = result.rows.filter((row) => row.table === table.name);
      const actualNames = actual.map((row) => row.column);
      const expectedNames = table.columns.map((column) => column.name);
      if (actualNames.join(',') !== expectedNames.join(',')) {
        problems.push(
          `${table.name}: columns [${actualNames.join(', ')}] != schema [${expectedNames.join(', ')}]`,
        );
        continue;
      }
      for (const column of table.columns) {
        const row = actual.find((candidate) => candidate.column === column.name);
        if (row === undefined) continue;
        const where = `${table.name}.${column.name}`;
        if (row.type !== column.type) problems.push(`${where}: type ${row.type} != ${column.type}`);
        if (row.nullable !== column.nullable)
          problems.push(`${where}: nullable ${String(row.nullable)} != ${String(column.nullable)}`);
        if (!defaultMatches(column.default, row.default)) {
          problems.push(
            `${where}: default ${String(row.default)} != ${JSON.stringify(column.default)}`,
          );
        }
        if (row.generated !== '' || row.identity !== '')
          problems.push(`${where}: generated/identity column`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('every table has the modelled primary key', async () => {
    const result = await db.owner.query<{ table: string; name: string; columns: string[] }>(`
      SELECT t.relname AS table, i.relname AS name,
             ARRAY(SELECT a.attname::text
                   FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                   JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
                   ORDER BY k.ord) AS columns
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND x.indisprimary`);
    const actual = Object.fromEntries(
      result.rows.map((row) => [row.table, { name: row.name, columns: row.columns }]),
    );
    expect(actual).toEqual(
      Object.fromEntries(
        expected.tables.map((table) => [
          table.name,
          { name: table.primaryKey.name, columns: [...table.primaryKey.columns] },
        ]),
      ),
    );
  });

  it('has exactly the modelled indexes: name, columns, uniqueness, partial predicate', async () => {
    const result = await db.owner.query<{
      table: string;
      name: string;
      columns: string[];
      unique: boolean;
      predicate: string | null;
      method: string;
      expressions: boolean;
      is_constraint: boolean;
    }>(`
      SELECT t.relname AS table, i.relname AS name,
             ARRAY(SELECT a.attname::text
                   FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                   JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
                   ORDER BY k.ord) AS columns,
             x.indisunique AS unique,
             pg_get_expr(x.indpred, x.indrelid) AS predicate,
             am.amname AS method,
             x.indexprs IS NOT NULL AS expressions,
             EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = x.indexrelid AND c.contype = 'u') AS is_constraint
      FROM pg_index x
      JOIN pg_class i ON i.oid = x.indexrelid
      JOIN pg_class t ON t.oid = x.indrelid
      JOIN pg_am am ON am.oid = i.relam
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND NOT x.indisprimary
      ORDER BY 1, 2`);

    // Prisma creates plain btree indexes; unique keys are indexes, not constraints.
    expect(
      result.rows.filter((row) => row.method !== 'btree' || row.expressions || row.is_constraint),
    ).toEqual([]);

    const describeIndex = (index: {
      name: string;
      columns: readonly string[];
      unique: boolean;
      predicate: string | null;
    }) =>
      `${index.unique ? 'UNIQUE ' : ''}${index.name}(${index.columns.join(', ')})${index.predicate === null ? '' : ` WHERE ${index.predicate}`}`;

    const actual = result.rows
      .map(
        (row) =>
          `${row.table}: ${describeIndex({ ...row, predicate: row.predicate === null ? null : normalisePredicate(row.predicate) })}`,
      )
      .sort();
    const wanted = expected.tables
      .flatMap((table) => table.indexes.map((index) => `${table.name}: ${describeIndex(index)}`))
      .sort();
    expect(actual).toEqual(wanted);
    expect(actual.length).toBe(99);
  });

  it('has exactly the modelled foreign keys: name, columns, target, actions', async () => {
    const actions: Record<string, string> = {
      r: 'RESTRICT',
      c: 'CASCADE',
      a: 'NO ACTION',
      n: 'SET NULL',
      d: 'SET DEFAULT',
    };
    const result = await db.owner.query<{
      table: string;
      name: string;
      columns: string[];
      referenced_table: string;
      referenced_columns: string[];
      del: string;
      upd: string;
      deferrable: boolean;
      match: string;
    }>(`
      SELECT t.relname AS table, c.conname AS name,
             ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                   JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum ORDER BY k.ord) AS columns,
             r.relname AS referenced_table,
             ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
                   JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum ORDER BY k.ord) AS referenced_columns,
             c.confdeltype AS del, c.confupdtype AS upd, c.condeferrable AS deferrable, c.confmatchtype AS match
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_class r ON r.oid = c.confrelid
      JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = 'public' AND c.contype = 'f'`);

    expect(result.rows.filter((row) => row.deferrable || row.match !== 's')).toEqual([]);

    const format = (
      table: string,
      key: {
        name: string;
        columns: readonly string[];
        referencedTable: string;
        referencedColumns: readonly string[];
        onDelete: string;
        onUpdate: string;
      },
    ) =>
      `${table}: ${key.name}(${key.columns.join(', ')}) -> ${key.referencedTable}(${key.referencedColumns.join(', ')}) ON DELETE ${key.onDelete} ON UPDATE ${key.onUpdate}`;

    const actual = result.rows
      .map((row) =>
        format(row.table, {
          name: row.name,
          columns: row.columns,
          referencedTable: row.referenced_table,
          referencedColumns: row.referenced_columns,
          onDelete: actions[row.del] ?? row.del,
          onUpdate: actions[row.upd] ?? row.upd,
        }),
      )
      .sort();
    const wanted = expected.tables
      .flatMap((table) => table.foreignKeys.map((key) => format(table.name, key)))
      .sort();
    expect(actual).toEqual(wanted);
    expect(actual.length).toBe(60);
  });

  it('there are no sequences: numbering uses counter tables, ids come from the application', async () => {
    const result = await db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'S'`,
    );
    expect(result.rows[0]?.n).toBe('0');
  });

  it('every model with a venueId is protected by Row Level Security', async () => {
    const tenantTables = expected.tables
      .filter((table) => table.columns.some((column) => column.name === 'venue_id'))
      .map((table) => table.name);
    expect(tenantTables).toHaveLength(30);
    const result = await db.owner.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
         AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)`,
    );
    const protectedTables = new Set(result.rows.map((row) => row.name));
    expect(tenantTables.filter((name) => !protectedTables.has(name))).toEqual([]);
    // users and venues are global tables with their own policies.
    expect(protectedTables.has('users') && protectedTables.has('venues')).toBe(true);
  });
});
