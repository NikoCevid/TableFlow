import { uuidv7 } from '@tableflow/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readMigrations } from '../src/migrations.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
  inRolledBackContext,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/** The menu's version (A-184): what the guest menu's tag is made of. */

let db: TestDatabase;
let a: VenueFixture;
let b: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('menu_versions');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
});

afterAll(async () => {
  await db.drop();
});

const versionOf = async (venueId: string) =>
  Number(
    (
      await db.owner.query<{ version: string }>(
        'SELECT version FROM menu_versions WHERE venue_id = $1',
        [venueId],
      )
    ).rows[0]?.version ?? 0,
  );

describe('the version moves in the same transaction as the change', () => {
  it('a change raises it as the runtime role, and a rollback takes it back', async () => {
    const before = await versionOf(a.venueId);
    await inRolledBackContext(db.app, { venueId: a.venueId }, async (client) => {
      await client.query('UPDATE products SET available = false WHERE id = $1', [a.productId]);
      const inside = await client.query<{ version: string }>(
        'SELECT version FROM menu_versions WHERE venue_id = $1',
        [a.venueId],
      );
      // Visible to the transaction itself: the same transaction as the change.
      expect(Number(inside.rows[0]?.version)).toBe(before + 1);
    });
    expect(await versionOf(a.venueId)).toBe(before);

    await inContext(db.app, { venueId: a.venueId }, (client) =>
      client.query('UPDATE products SET available = false WHERE id = $1', [a.productId]),
    );
    expect(await versionOf(a.venueId)).toBe(before + 1);
  });

  it.each([
    ['categories', 'sort_order = sort_order + 1'],
    ['products', 'sort_order = sort_order + 1'],
    ['modifier_groups', 'sort_order = sort_order + 1'],
    ['modifiers', 'sort_order = sort_order + 1'],
    ['product_modifier_groups', 'sort_order = sort_order + 1'],
  ])('a change of %s raises it, and only for its own venue', async (table, assignment) => {
    const [mine, theirs] = [await versionOf(a.venueId), await versionOf(b.venueId)];
    await db.owner.query(`UPDATE ${table} SET ${assignment} WHERE venue_id = $1`, [a.venueId]);
    expect(await versionOf(a.venueId)).toBeGreaterThan(mine);
    expect(await versionOf(b.venueId)).toBe(theirs);
  });

  it('a new product and a removed link raise it too', async () => {
    const before = await versionOf(a.venueId);
    await db.owner.query(
      `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross)
       SELECT $1, venue_id, category_id, '{"hr":"Novo"}', 100 FROM products WHERE id = $2`,
      [uuidv7(), a.productId],
    );
    expect(await versionOf(a.venueId)).toBe(before + 1);
    await db.owner.query('DELETE FROM product_modifier_groups WHERE venue_id = $1', [a.venueId]);
    expect(await versionOf(a.venueId)).toBeGreaterThan(before + 1);
  });

  it('orders and tables do not move it', async () => {
    const before = await versionOf(a.venueId);
    await db.owner.query('UPDATE tables SET capacity = 4 WHERE venue_id = $1', [a.venueId]);
    expect(await versionOf(a.venueId)).toBe(before);
  });
});

describe('a tenant table like the others', () => {
  it('the runtime role reads only its own venue, and writes nothing', async () => {
    await inRolledBackContext(db.app, { venueId: a.venueId }, async (client) => {
      const rows = await client.query<{ venue_id: string }>('SELECT venue_id FROM menu_versions');
      expect(rows.rows.map((row) => row.venue_id)).toEqual([a.venueId]);
    });
    for (const sql of [
      `UPDATE menu_versions SET version = 99`,
      `DELETE FROM menu_versions`,
      `INSERT INTO menu_versions (venue_id, version) VALUES ('${a.venueId}', 99)`,
    ]) {
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, { venueId: a.venueId }, (client) => client.query(sql)),
        ),
        sql,
      ).toBe('42501');
    }
    // Without a venue context: nothing.
    await inRolledBackContext(db.app, {}, async (client) => {
      expect((await client.query('SELECT 1 FROM menu_versions')).rowCount).toBe(0);
    });
  });
});

describe('the migration', () => {
  // Migrated in a hook up to the step before, as an existing database would be:
  // under the whole suite that takes longer than a test may.
  const database = 'tableflow_test_menu_versions_backfill';
  const onDatabase = (name: string) =>
    Object.assign(new URL(db.ownerUrl), { pathname: `/${name}` }).toString();
  let version: number[] = [];

  const recreate = async (create: boolean) => {
    const admin = new pg.Client({ connectionString: onDatabase('postgres') });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      if (create) await admin.query(`CREATE DATABASE ${database}`);
    } finally {
      await admin.end();
    }
  };

  beforeAll(async () => {
    await recreate(true);
    const client = new pg.Client({ connectionString: onDatabase(database) });
    await client.connect();
    try {
      const migrations = readMigrations();
      const at = migrations.findIndex((migration) => migration.name.endsWith('_menu_versions'));
      for (const migration of migrations.slice(0, at)) await client.query(migration.sql);
      const venue = await createVenueFixture(client, 'Old');
      await client.query(migrations[at]?.sql ?? '');
      const rows = await client.query<{ version: string }>(
        'SELECT version FROM menu_versions WHERE venue_id = $1',
        [venue.venueId],
      );
      version = rows.rows.map((row) => Number(row.version));
    } finally {
      await client.end();
    }
  });

  afterAll(async () => {
    await recreate(false);
  });

  it('gives every venue that existed before it a starting version', () => {
    expect(version).toEqual([1]);
  });
});
