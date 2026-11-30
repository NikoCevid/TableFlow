import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inRolledBackContext,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/**
 * A-205 phase 2c: a category is prepared at a station (BAR by default), a
 * product may override it, the catalogue suggests one; an order line keeps
 * the station it was prepared at, and a café order has only BAR lines.
 */

let db: TestDatabase;
let a: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('stations');
  a = await createVenueFixture(db.owner, 'A');
});

afterAll(async () => {
  await db.drop();
});

/** An order with one line at `station` (the column left out when undefined). */
async function order(kitchenFlow: boolean, station?: 'BAR' | 'KITCHEN'): Promise<string> {
  const id = uuidv7();
  const client = await db.owner.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency, total_gross, kitchen_flow)
       VALUES ($1, $2, $3, $4, CURRENT_DATE, next_order_number($2, CURRENT_DATE), 'EUR', 250, $5)`,
      [id, a.venueId, a.tableId, a.guestSessionId, kitchenFlow],
    );
    const columns = station === undefined ? '' : ', station';
    const value = station === undefined ? '' : ', $5::station';
    await client.query(
      `INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                unit_price_gross, quantity, line_total_gross${columns})
       VALUES ($1, $2, $3, $4, 'Espresso', 250, 1, 250${value})`,
      [uuidv7(), a.venueId, id, a.productId, ...(station === undefined ? [] : [station])],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  return id;
}

const stationOf = async (orderId: string) =>
  (
    await db.owner.query<{ station: string }>(
      'SELECT station FROM order_items WHERE order_id = $1',
      [orderId],
    )
  ).rows.map((row) => row.station);

describe('the station of an order line', () => {
  it('is BAR by default: every existing order is a café order', async () => {
    expect(await stationOf(await order(false))).toEqual(['BAR']);
  });

  it('a café order has only BAR lines; a kitchen order may have either', async () => {
    expect(await sqlStateOfRejection(order(false, 'KITCHEN'))).toBe(E.CHECK_VIOLATION);
    expect(await stationOf(await order(true, 'KITCHEN'))).toEqual(['KITCHEN']);
    expect(await stationOf(await order(true, 'BAR'))).toEqual(['BAR']);
  });

  it('never changes (order_items is append-only)', async () => {
    const id = await order(true, 'KITCHEN');
    expect(
      await sqlStateOfRejection(
        db.owner.query("UPDATE order_items SET station = 'BAR' WHERE order_id = $1", [id]),
      ),
    ).toBe(E.APPEND_ONLY);
  });
});

describe('the station of the menu', () => {
  it('a category is BAR by default, a product follows its category (NULL), the catalogue suggests BAR', async () => {
    const category = await db.owner.query<{ station: string }>(
      'SELECT station FROM categories WHERE id = $1',
      [a.categoryId],
    );
    expect(category.rows[0]?.station).toBe('BAR');
    const product = await db.owner.query<{ station: string | null }>(
      'SELECT station FROM products WHERE id = $1',
      [a.productId],
    );
    expect(product.rows[0]?.station).toBeNull();
    const catalog = await db.owner.query<{ station: string }>(
      `INSERT INTO catalog_categories (id, name_i18n, name_norm) VALUES ($1, '{"hr":"Juhe"}', 'juhe')
       RETURNING station`,
      [uuidv7()],
    );
    expect(catalog.rows[0]?.station).toBe('BAR');
  });

  it("the venue's staff set them, inside their venue", async () => {
    await inRolledBackContext(db.app, { venueId: a.venueId }, async (client) => {
      await client.query(
        "UPDATE categories SET station = 'KITCHEN', version = version + 1 WHERE id = $1",
        [a.categoryId],
      );
      await client.query(
        "UPDATE products SET station = 'BAR', version = version + 1 WHERE id = $1",
        [a.productId],
      );
      const rows = await client.query<{ c: string; p: string }>(
        `SELECT c.station AS c, p.station AS p FROM products p JOIN categories c ON c.id = p.category_id
          WHERE p.id = $1`,
        [a.productId],
      );
      expect(rows.rows).toEqual([{ c: 'KITCHEN', p: 'BAR' }]);
    });
    expect(
      await sqlStateOfRejection(
        db.owner.query("UPDATE categories SET station = 'GRILL' WHERE id = $1", [a.categoryId]),
      ),
    ).toBe('22P02');
  });
});
