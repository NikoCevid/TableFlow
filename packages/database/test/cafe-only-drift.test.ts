import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readMigrations } from '../src/migrations.ts';
import {
  type TestDatabase,
  createTestDatabase,
  createVenueFixture,
  insertOrder,
} from '../src/testing/index.ts';

/**
 * A-208: TableFlow is for cafés and bars only. The migration
 * 20261204120000_cafe_only undoes A-205's two migrations, which stay as they
 * are. This suite proves it: a database migrated up to the last migration
 * before A-205 and one migrated to the end have the same schema, compared by
 * name (column order is not compared: a dropped column leaves its slot).
 */

const BEFORE_A205 = '20261125120000_security_notifications_cleanup';
const CAFE_ONLY = '20261204120000_cafe_only';

let before: TestDatabase;
let after: TestDatabase;

beforeAll(async () => {
  [before, after] = await Promise.all([
    createTestDatabase('cafe_only_before', { upTo: BEFORE_A205 }),
    createTestDatabase('cafe_only_after', { upTo: CAFE_ONLY }),
  ]);
}, 120_000);

afterAll(async () => {
  await Promise.all([before.drop(), after.drop()]);
});

/** Every catalogue query: one sorted list of plain rows per kind of object. */
const CATALOGUE: Readonly<Record<string, string>> = {
  relations: `
    SELECT c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity, c.relacl::text AS acl
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'i')`,
  columns: `
    SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull,
           pg_get_expr(d.adbin, d.adrelid) AS default_value, a.attacl::text AS acl
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
       AND a.attnum > 0 AND NOT a.attisdropped`,
  constraints: `
    SELECT c.conrelid::regclass::text AS relation, c.conname, c.contype,
           pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname = 'public'`,
  indexes: `SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'`,
  triggers: `
    SELECT t.tgrelid::regclass::text AS relation, t.tgname, pg_get_triggerdef(t.oid) AS definition,
           t.tgenabled
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND NOT t.tgisinternal`,
  functions: `
    SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS arguments,
           pg_get_function_result(p.oid) AS result, p.prosecdef, p.provolatile,
           p.proconfig::text AS config, md5(p.prosrc) AS body, p.proacl::text AS acl
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'`,
  types: `
    SELECT t.typname, t.typtype,
           (SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)
              FROM pg_enum e WHERE e.enumtypid = t.oid) AS enum_values
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = 'public' AND t.typtype IN ('e', 'd', 'c')
       AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.reltype = t.oid)`,
  policies: `
    SELECT tablename, policyname, permissive, roles::text, cmd, qual, with_check
      FROM pg_policies WHERE schemaname = 'public'`,
  schemaPrivileges: `
    SELECT n.nspname, n.nspacl::text AS acl FROM pg_namespace n WHERE n.nspname = 'public'`,
  defaultPrivileges: `
    SELECT d.defaclrole::regrole::text AS role, d.defaclobjtype, d.defaclacl::text AS acl
      FROM pg_default_acl d`,
};

async function catalogue(db: TestDatabase): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {};
  for (const [kind, sql] of Object.entries(CATALOGUE)) {
    const rows = (await db.owner.query<Record<string, unknown>>(sql)).rows;
    result[kind] = rows
      .map((row) =>
        JSON.stringify(row).replaceAll(before.name, '<db>').replaceAll(after.name, '<db>'),
      )
      .sort();
  }
  return result;
}

describe('A-208: the schema is that of before A-205', () => {
  it('every table, column, constraint, index, trigger, function, type, policy and grant', async () => {
    const [was, is] = await Promise.all([catalogue(before), catalogue(after)]);
    for (const kind of Object.keys(CATALOGUE)) {
      // There are no default privileges (ALTER DEFAULT PRIVILEGES is never used).
      if (kind !== 'defaultPrivileges') expect(was[kind]?.length, kind).toBeGreaterThan(0);
      expect({ kind, rows: is[kind] }).toEqual({ kind, rows: was[kind] });
    }
  });

  it('A-205 left nothing behind', async () => {
    const leftovers = await after.owner.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname ~ '(venue_feature|kitchen)'
       UNION ALL
       SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname ~ '(venue_type|venue_feature|kitchen)'
       UNION ALL
       SELECT a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT a.attisdropped
          AND a.attname IN ('venue_type', 'kitchen_flow', 'outside_kitchen')`,
    );
    expect(leftovers.rows).toEqual([]);
  });

  it('refuses a database that has a kitchen order', async () => {
    const sql = readMigrations().find((m) => m.name === CAFE_ONLY)?.sql;
    expect(sql).toBeDefined();
    const probe = await createTestDatabase('cafe_only_refuses', {
      upTo: '20261201120000_kitchen_flow',
    });
    try {
      // A restaurant's order, as 2a made them (the column took its value at creation).
      await probe.owner.query('ALTER TABLE orders ALTER COLUMN kitchen_flow SET DEFAULT true');
      const venue = await createVenueFixture(probe.owner, 'kitchen');
      await insertOrder(probe.owner, venue);
      await expect(probe.owner.query(sql ?? '')).rejects.toThrow(/kitchen orders exist/);
      const still = await probe.owner.query<{ n: string }>(
        'SELECT count(*) AS n FROM orders WHERE kitchen_flow',
      );
      expect(still.rows[0]?.n).toBe('1');
    } finally {
      await probe.drop();
    }
  }, 120_000);
});
