import { uuidv7 } from '@tableflow/shared';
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

/** The base price of a product and the venue's reference date (A-225). */

const CHECK_VIOLATION = '23514';
const NOT_NULL_VIOLATION = '23502';
const RLS_OR_PRIVILEGE = '42501';

let db: TestDatabase;
let a: VenueFixture;
let b: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('base_price');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
});

afterAll(async () => {
  await db.drop();
});

const setBase = (gross: number | null, date: string | null) =>
  inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
    client.query('UPDATE products SET base_price_gross = $2, base_price_date = $3 WHERE id = $1', [
      a.productId,
      gross,
      date,
    ]),
  );

describe('the migration', () => {
  it('only adds: no DROP, no rewrite of a row, no change of a column that was there', () => {
    const sql = readMigrations().find(({ name }) => name.endsWith('_base_price'))?.sql ?? '';
    const code = sql.replace(/--.*$/gm, '');
    expect(code).toMatch(/ADD COLUMN "base_price_gross" INTEGER/);
    expect(code).not.toMatch(/\b(DROP|DELETE|INSERT|ALTER COLUMN|RENAME)\b/i);
    expect(code).not.toMatch(/\bUPDATE\s+\w+\s+SET\b/i);
  });

  it('a venue starts at 10 Sep 2026, a product without a base price', async () => {
    const venue = await db.owner.query<{ day: string }>(
      'SELECT base_price_reference_date::text AS day FROM venues WHERE id = $1',
      [a.venueId],
    );
    expect(venue.rows[0]?.day).toBe('2026-09-10');
    const product = await db.owner.query(
      'SELECT base_price_gross, base_price_date FROM products WHERE id = $1',
      [a.productId],
    );
    expect(product.rows[0]).toEqual({ base_price_gross: null, base_price_date: null });
  });

  it('the catalogue and orders have no base price', async () => {
    const tables = await db.owner.query<{ table_name: string }>(
      `SELECT DISTINCT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name LIKE 'base_price%' ORDER BY 1`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual(['products', 'venues']);
  });
});

describe('the CHECKs', () => {
  it.each([
    [0, '2026-09-10'],
    [280, '2026-09-10'],
    [100_000_000, '2025-05-02'],
    [null, null],
  ])('accepts %s on %s', async (gross, date) => {
    expect((await setBase(gross, date)).rowCount).toBe(1);
  });

  it.each([
    ['a price without its date', 280, null],
    ['a date without its price', null, '2026-09-10'],
    ['a negative price', -1, '2026-09-10'],
    ['a price over the maximum', 100_000_001, '2026-09-10'],
  ])('refuses %s', async (_label, gross, date) => {
    expect(await sqlStateOfRejection(setBase(gross, date))).toBe(CHECK_VIOLATION);
  });

  it('the reference date is never empty', async () => {
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
          client.query('UPDATE venues SET base_price_reference_date = NULL WHERE id = $1', [
            a.venueId,
          ]),
        ),
      ),
    ).toBe(NOT_NULL_VIOLATION);
  });
});

describe('tenant isolation', () => {
  it("another venue's base price is neither seen nor changed", async () => {
    await db.owner.query(
      `UPDATE products SET base_price_gross = 111, base_price_date = '2026-09-10' WHERE id = $1`,
      [b.productId],
    );
    await inRolledBackContext(db.app, { venueId: a.venueId }, async (client) => {
      const seen = await client.query('SELECT 1 FROM products WHERE base_price_gross = 111');
      expect(seen.rowCount).toBe(0);
      const changed = await client.query(
        `UPDATE products SET base_price_gross = 1, base_price_date = '2026-09-10' WHERE id = $1`,
        [b.productId],
      );
      expect(changed.rowCount).toBe(0);
    });
  });

  it("another venue's reference date is not changed; its own is", async () => {
    await inRolledBackContext(db.app, { venueId: a.venueId }, async (client) => {
      const update = (id: string) =>
        client.query(`UPDATE venues SET base_price_reference_date = '2025-05-02' WHERE id = $1`, [
          id,
        ]);
      expect((await update(b.venueId)).rowCount).toBe(0);
      expect((await update(a.venueId)).rowCount).toBe(1);
    });
  });

  it('a product with a base price cannot be put into another venue', async () => {
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
          client.query(
            `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross,
                                   base_price_gross, base_price_date)
             VALUES ($1, $2, $3, '{"hr":"X"}', 1, 1, '2026-09-10')`,
            [uuidv7(), b.venueId, b.categoryId],
          ),
        ),
      ),
    ).toBe(RLS_OR_PRIVILEGE);
  });
});

it('a base price moves the menu version, so a cached guest menu is read again', async () => {
  const version = async () =>
    Number(
      (
        await db.owner.query<{ version: string }>(
          'SELECT version FROM menu_versions WHERE venue_id = $1',
          [a.venueId],
        )
      ).rows[0]?.version,
    );
  const before = await version();
  await inContext(db.app, { venueId: a.venueId }, (client) =>
    client.query(
      `UPDATE products SET base_price_gross = 280, base_price_date = '2026-09-10' WHERE id = $1`,
      [a.productId],
    ),
  );
  expect(await version()).toBe(before + 1);
});
