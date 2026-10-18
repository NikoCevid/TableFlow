import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
  inRolledBackContext,
  insertOrder,
  sqlStateOfRejection,
  transitionOrder,
} from '../src/testing/index.ts';

/**
 * Analytics (migration 20261018120000_analytics): the trigger that marks a
 * business day, and worker_analytics_rollup_day() run as the REAL worker role.
 */

let db: TestDatabase;

const PERMISSION_DENIED = '42501';

beforeAll(async () => {
  db = await createTestDatabase('analytics');
});

afterAll(async () => {
  await db.drop();
});

let fixtureCounter = 0;
const venue = async (): Promise<VenueFixture> => {
  fixtureCounter += 1;
  return createVenueFixture(db.owner, `N${String(fixtureCounter)}`);
};

const rollupDay = async (): Promise<string> => {
  const result = await db.worker.query<{ outcome: string }>(
    'SELECT worker_analytics_rollup_day() AS outcome',
  );
  return result.rows[0]?.outcome ?? '';
};

/** Computes every marked day, as the worker's job does; answers how many. */
const rollupAll = async (): Promise<number> => {
  let computed = 0;
  for (let call = 0; call < 10_000; call += 1) {
    const outcome = await rollupDay();
    if (outcome !== 'computed') return computed;
    computed += 1;
  }
  throw new Error('rollupAll: did not finish');
};

const mark = async (venueId: string, date: string) => {
  const result = await db.owner.query<{ marked_seq: string }>(
    'SELECT marked_seq FROM analytics_dirty_days WHERE venue_id = $1 AND business_date = $2',
    [venueId, date],
  );
  const seq = result.rows[0]?.marked_seq;
  return seq === undefined ? null : Number(seq);
};

const daily = async (venueId: string, date: string) => {
  const result = await db.owner.query<{
    currency: string;
    orders_placed: number;
    orders_cancelled: number;
    orders_delivered: number;
    total_gross: string;
  }>(
    `SELECT currency, orders_placed, orders_cancelled, orders_delivered, total_gross
       FROM analytics_daily WHERE venue_id = $1 AND business_date = $2`,
    [venueId, date],
  );
  const row = result.rows[0];
  return row === undefined ? null : { ...row, total_gross: Number(row.total_gross) };
};

/** Moves an order along the happy path to DELIVERED. */
const deliver = async (orderId: string) => {
  const steps = ['PENDING', 'CONFIRMED', 'IN_PREPARATION', 'READY', 'DELIVERED'];
  for (let i = 0; i < steps.length - 1; i += 1) {
    expect(await transitionOrder(db.owner, orderId, steps[i] ?? '', steps[i + 1] ?? '', i)).toBe(1);
  }
};

describe('marking the business day', () => {
  it('a new order marks its day; a change of status marks it again; other changes do not', async () => {
    const f = await venue();
    const date = '2026-09-01';
    expect(await mark(f.venueId, date)).toBeNull();
    const order = await insertOrder(db.owner, f, { businessDate: date });
    expect(await mark(f.venueId, date)).toBe(1);
    await insertOrder(db.owner, f, { businessDate: date });
    expect(await mark(f.venueId, date)).toBe(2);
    expect(await transitionOrder(db.owner, order.orderId, 'PENDING', 'CONFIRMED', 0)).toBe(1);
    expect(await mark(f.venueId, date)).toBe(3);
    // Acknowledging changes no figure: no mark.
    await db.owner.query(
      `UPDATE orders SET acknowledged_at = now(), version = version + 1 WHERE id = $1`,
      [order.orderId],
    );
    expect(await mark(f.venueId, date)).toBe(3);
  });

  it('works for the API role, which itself cannot write the table', async () => {
    const f = await venue();
    await inContext(db.app, { venueId: f.venueId }, async (client) => {
      await insertOrder(client, f, { businessDate: '2026-09-02' });
    });
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { venueId: f.venueId }, (client) =>
          client.query(
            `INSERT INTO analytics_dirty_days (venue_id, business_date) VALUES ($1, '2026-09-03')`,
            [f.venueId],
          ),
        ),
      ),
    ).toBe(PERMISSION_DENIED);
    expect(await mark(f.venueId, '2026-09-02')).toBe(1);
  });
});

describe('worker_analytics_rollup_day()', () => {
  it('computes a day: counts, the total without cancelled orders, products, local hours', async () => {
    const f = await venue();
    const date = '2026-09-10';
    const delivered = await insertOrder(db.owner, f, { businessDate: date, ageSeconds: 7200 });
    const twice = await insertOrder(db.owner, f, { businessDate: date, quantity: 2 });
    const cancelled = await insertOrder(db.owner, f, { businessDate: date, quantity: 3 });
    await deliver(delivered.orderId);
    expect(await transitionOrder(db.owner, cancelled.orderId, 'PENDING', 'CANCELLED', 0)).toBe(1);
    // Another venue and another day of this venue: untouched by this day's figures.
    await insertOrder(db.owner, await venue(), { businessDate: date, quantity: 5 });
    await insertOrder(db.owner, f, { businessDate: '2026-09-11', quantity: 7 });

    expect(await rollupAll()).toBeGreaterThanOrEqual(3);
    expect(await mark(f.venueId, date)).toBeNull();

    expect(await daily(f.venueId, date)).toEqual({
      currency: 'EUR',
      orders_placed: 3,
      orders_cancelled: 1,
      orders_delivered: 1,
      total_gross: delivered.totalGross + twice.totalGross,
    });

    const products = await db.owner.query<{
      product_id: string;
      product_name: string;
      quantity: number;
      total_gross: string;
    }>(
      `SELECT product_id, product_name, quantity, total_gross FROM analytics_products
        WHERE venue_id = $1 AND business_date = $2`,
      [f.venueId, date],
    );
    expect(products.rows).toEqual([
      {
        product_id: f.productId,
        product_name: 'Espresso',
        quantity: 3,
        total_gross: String(delivered.totalGross + twice.totalGross),
      },
    ]);

    // Hours in the venue's time zone, as the database itself converts them.
    const expectedHours = await db.owner.query<{ hour: number; orders: string }>(
      `SELECT extract(hour FROM o.created_at AT TIME ZONE v.timezone)::int AS hour, count(*) AS orders
         FROM orders o JOIN venues v ON v.id = o.venue_id
        WHERE o.venue_id = $1 AND o.business_date = $2 GROUP BY 1 ORDER BY 1`,
      [f.venueId, date],
    );
    const hours = await db.owner.query<{ hour: number; orders: number }>(
      `SELECT hour, orders FROM analytics_hourly WHERE venue_id = $1 AND business_date = $2 ORDER BY hour`,
      [f.venueId, date],
    );
    expect(hours.rows).toEqual(
      expectedHours.rows.map((row) => ({ hour: row.hour, orders: Number(row.orders) })),
    );
    expect(hours.rows.reduce((sum, row) => sum + row.orders, 0)).toBe(3);
    expect(hours.rows.length).toBe(2); // two hours apart

    expect(await daily(f.venueId, '2026-09-11')).toMatchObject({ orders_placed: 1 });
  });

  it('is idempotent: computing a day again gives the same rows', async () => {
    const f = await venue();
    const date = '2026-09-12';
    await insertOrder(db.owner, f, { businessDate: date, quantity: 2 });
    await rollupAll();
    const first = await daily(f.venueId, date);
    await db.owner.query(
      `INSERT INTO analytics_dirty_days (venue_id, business_date) VALUES ($1, $2)`,
      [f.venueId, date],
    );
    expect(await rollupAll()).toBe(1);
    expect(await daily(f.venueId, date)).toEqual(first);
  });

  it('a change that commits while the day is computed keeps the mark; the next run sees it', async () => {
    const f = await venue();
    const date = '2026-09-13';
    await rollupAll(); // only this day is marked below
    const order = await insertOrder(db.owner, f, { businessDate: date });

    const change = await db.owner.connect();
    try {
      await change.query('BEGIN');
      // Uncommitted: the rollup cannot see the cancellation, and the mark is locked.
      expect(await transitionOrder(change, order.orderId, 'PENDING', 'CANCELLED', 0)).toBe(1);
      const rollup = rollupDay();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await change.query('COMMIT');
      expect(await rollup).toBe('computed');
    } finally {
      change.release();
    }
    // The first run counted the order as open, and left the day marked.
    expect(await mark(f.venueId, date)).toBe(2);
    expect(await rollupAll()).toBe(1);
    expect(await daily(f.venueId, date)).toMatchObject({
      orders_placed: 1,
      orders_cancelled: 1,
      total_gross: 0,
    });
    expect(await mark(f.venueId, date)).toBeNull();
  });

  it('one rollup at a time: a second caller is told "busy" while the first transaction is open', async () => {
    const f = await venue();
    await insertOrder(db.owner, f, { businessDate: '2026-09-14' });
    await insertOrder(db.owner, f, { businessDate: '2026-09-15' });
    const first = await db.worker.connect();
    try {
      await first.query('BEGIN');
      const own = await first.query<{ outcome: string }>(
        'SELECT worker_analytics_rollup_day() AS outcome',
      );
      expect(own.rows[0]?.outcome).toBe('computed');
      expect(await rollupDay()).toBe('busy');
      await first.query('COMMIT');
    } finally {
      first.release();
    }
    expect(await rollupAll()).toBeGreaterThanOrEqual(1);
  });

  it('one transaction per day: an order write waits at most for one day, never a batch', async () => {
    await rollupAll();
    const f = await venue();
    // Two marked days; the worker's transaction computes only one of them.
    await insertOrder(db.owner, f, { businessDate: '2026-09-16' });
    await insertOrder(db.owner, f, { businessDate: '2026-09-17' });
    const worker = await db.worker.connect();
    const writer = await db.owner.connect();
    try {
      await worker.query('BEGIN');
      await worker.query('SELECT worker_analytics_rollup_day()');
      // The other day's mark is free: an order of that day is not held up.
      await writer.query("SET lock_timeout = '1s'");
      await insertOrder(writer, f, { businessDate: '2026-09-17' });
      await worker.query('COMMIT');
    } finally {
      worker.release();
      await writer.query('RESET lock_timeout');
      writer.release();
    }
    expect(await rollupAll()).toBe(1);
    expect(await daily(f.venueId, '2026-09-17')).toMatchObject({ orders_placed: 2 });
  });

  it('a day that cannot be computed goes to the back of the queue; the others go on', async () => {
    await rollupAll();
    const broken = await venue();
    const fine = await venue();
    await insertOrder(db.owner, broken, { businessDate: '2026-09-18' });
    await insertOrder(db.owner, fine, { businessDate: '2026-09-18' });
    // A time zone PostgreSQL does not know (only possible by going around the check).
    await db.owner.query('ALTER TABLE venues DISABLE TRIGGER venues_validate_timezone');
    await db.owner.query(`UPDATE venues SET timezone = 'Nowhere/Zone' WHERE id = $1`, [
      broken.venueId,
    ]);
    try {
      expect(await rollupDay()).toBe('failed');
      expect(await rollupDay()).toBe('computed');
      expect(await daily(fine.venueId, '2026-09-18')).toMatchObject({ orders_placed: 1 });
      expect(await mark(broken.venueId, '2026-09-18')).toBe(1);
      expect(await daily(broken.venueId, '2026-09-18')).toBeNull();
    } finally {
      await db.owner.query(`UPDATE venues SET timezone = 'Europe/Zagreb' WHERE id = $1`, [
        broken.venueId,
      ]);
      await db.owner.query('ALTER TABLE venues ENABLE TRIGGER venues_validate_timezone');
    }
    expect(await rollupAll()).toBe(1);
    expect(await mark(broken.venueId, '2026-09-18')).toBeNull();
  });

  it('a day whose orders are all gone from the count has no figures (and no mark)', async () => {
    const f = await venue();
    await db.owner.query(
      `INSERT INTO analytics_dirty_days (venue_id, business_date) VALUES ($1, '2026-09-20')`,
      [f.venueId],
    );
    await rollupAll();
    expect(await daily(f.venueId, '2026-09-20')).toBeNull();
    expect(await mark(f.venueId, '2026-09-20')).toBeNull();
  });
});

describe('privileges', () => {
  it('the worker may only call the function; the API may only read, inside its venue', async () => {
    const f = await venue();
    const other = await venue();
    await insertOrder(db.owner, f, { businessDate: '2026-09-21' });
    await insertOrder(db.owner, other, { businessDate: '2026-09-21' });
    await rollupAll();

    for (const statement of [
      'SELECT * FROM analytics_daily',
      'SELECT * FROM analytics_dirty_days',
      'DELETE FROM analytics_products',
      "SELECT tf_analytics_compute_day(gen_random_uuid(), '2026-01-01')",
    ]) {
      expect(await sqlStateOfRejection(db.worker.query(statement)), statement).toBe(
        PERMISSION_DENIED,
      );
    }
    expect(await sqlStateOfRejection(db.app.query('SELECT worker_analytics_rollup_day()'))).toBe(
      PERMISSION_DENIED,
    );

    await inContext(db.app, { venueId: f.venueId }, async (client) => {
      const rows = await client.query<{ venue_id: string }>('SELECT venue_id FROM analytics_daily');
      expect(rows.rows.map((row) => row.venue_id)).toEqual([f.venueId]);
    });
    for (const statement of [
      `UPDATE analytics_daily SET orders_placed = 0`,
      `DELETE FROM analytics_hourly`,
      `INSERT INTO analytics_daily (venue_id, business_date, currency, orders_placed, orders_cancelled,
           orders_delivered, total_gross, computed_at)
         VALUES ('${f.venueId}', '2026-01-01', 'EUR', 1, 0, 0, 1, now())`,
    ]) {
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, { venueId: f.venueId }, (client) => client.query(statement)),
        ),
        statement,
      ).toBe(PERMISSION_DENIED);
    }
    // No context: nothing.
    const none = await db.app.query('SELECT 1 FROM analytics_daily');
    expect(none.rowCount).toBe(0);
  });
});
