import type { OrderStatus } from '@tableflow/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readMigrations } from '../src/migrations.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  insertOrder,
  transitionOrder,
} from '../src/testing/index.ts';

/**
 * A-212 C, the migration 20261206120000_table_finished on a database that has
 * orders from before it. Accepted orders the 15-minute rule had already taken
 * off the board are delivered (so they do not come back to a board that has no
 * time limit); everything else is left as it was.
 */

const BEFORE = '20261205130000_guest_session_idle';
const MIGRATION = '20261206120000_table_finished';

let db: TestDatabase;
let venue: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('table_finished_migration', { upTo: BEFORE });
  venue = await createVenueFixture(db.owner, 'finish');
}, 120_000);

afterAll(async () => {
  await db.drop();
});

const PATH: Record<OrderStatus, OrderStatus[]> = {
  PENDING: [],
  CONFIRMED: ['CONFIRMED'],
  IN_PREPARATION: ['CONFIRMED', 'IN_PREPARATION'],
  READY: ['CONFIRMED', 'IN_PREPARATION', 'READY'],
  DELIVERED: ['CONFIRMED', 'IN_PREPARATION', 'READY', 'DELIVERED'],
  CANCELLED: ['CANCELLED'],
};

/** An order in `status`, its last change `minutesAgo` (set past the trigger, as test set-up). */
async function orderIn(status: OrderStatus, minutesAgo: number): Promise<string> {
  const { orderId } = await insertOrder(db.owner, venue);
  let current: OrderStatus = 'PENDING';
  let version = 0;
  for (const next of PATH[status]) {
    expect(await transitionOrder(db.owner, orderId, current, next, version)).toBe(1);
    current = next;
    version += 1;
  }
  await db.owner.query('ALTER TABLE orders DISABLE TRIGGER orders_before_update');
  await db.owner.query(
    `UPDATE orders SET updated_at = now() - make_interval(mins => $2) WHERE id = $1`,
    [orderId, minutesAgo],
  );
  await db.owner.query('ALTER TABLE orders ENABLE TRIGGER orders_before_update');
  return orderId;
}

const stateOf = async (orderId: string) =>
  (
    await db.owner.query<{ status: OrderStatus; version: number }>(
      'SELECT status, version FROM orders WHERE id = $1',
      [orderId],
    )
  ).rows[0];

const historyOf = async (orderId: string) =>
  (
    await db.owner.query<{ from_status: string; to_status: string; actor_type: string }>(
      `SELECT from_status, to_status, actor_type FROM order_status_history
        WHERE order_id = $1 AND actor_type = 'SYSTEM' ORDER BY created_at, id`,
      [orderId],
    )
  ).rows;

describe(`${MIGRATION} on orders from before it`, () => {
  let ids: Record<string, string>;
  let before: Record<string, { status: OrderStatus; version: number } | undefined>;

  beforeAll(async () => {
    ids = {
      pendingOld: await orderIn('PENDING', 600),
      confirmedOld: await orderIn('CONFIRMED', 16),
      confirmedRecent: await orderIn('CONFIRMED', 14),
      preparingOld: await orderIn('IN_PREPARATION', 60),
      readyOld: await orderIn('READY', 60),
      delivered: await orderIn('DELIVERED', 600),
      cancelled: await orderIn('CANCELLED', 600),
    };
    before = Object.fromEntries(
      await Promise.all(Object.entries(ids).map(async ([key, id]) => [key, await stateOf(id)])),
    );
    const migration = readMigrations().find((candidate) => candidate.name === MIGRATION);
    expect(migration).toBeDefined();
    const client = await db.owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(migration?.sql ?? '');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  }, 60_000);

  it('delivers accepted orders already off the board, one version step each, by SYSTEM', async () => {
    expect(await stateOf(ids.confirmedOld ?? '')).toEqual({
      status: 'DELIVERED',
      version: (before.confirmedOld?.version ?? 0) + 1,
    });
    expect(await historyOf(ids.confirmedOld ?? '')).toEqual([
      { from_status: 'CONFIRMED', to_status: 'DELIVERED', actor_type: 'SYSTEM' },
    ]);
    expect(await stateOf(ids.readyOld ?? '')).toEqual({
      status: 'DELIVERED',
      version: (before.readyOld?.version ?? 0) + 1,
    });
    // In preparation has no direct step: through READY, as the kitchen would.
    expect(await stateOf(ids.preparingOld ?? '')).toEqual({
      status: 'DELIVERED',
      version: (before.preparingOld?.version ?? 0) + 2,
    });
    expect(await historyOf(ids.preparingOld ?? '')).toEqual([
      { from_status: 'IN_PREPARATION', to_status: 'READY', actor_type: 'SYSTEM' },
      { from_status: 'READY', to_status: 'DELIVERED', actor_type: 'SYSTEM' },
    ]);
  });

  it('leaves everything else as it was: waiting, accepted a moment ago, finished', async () => {
    for (const key of ['pendingOld', 'confirmedRecent', 'delivered', 'cancelled']) {
      expect(await stateOf(ids[key] ?? ''), key).toEqual(before[key]);
      expect(await historyOf(ids[key] ?? ''), key).toEqual([]);
    }
  });

  it('marks the days for analytics to compute again; the temporary list is gone', async () => {
    const marked = await db.owner.query('SELECT 1 FROM analytics_dirty_days WHERE venue_id = $1', [
      venue.venueId,
    ]);
    expect(marked.rowCount).toBeGreaterThan(0);
    const leftover = await db.owner.query(
      `SELECT 1 FROM pg_class WHERE relname = 'tf_a212_delivered'`,
    );
    expect(leftover.rowCount).toBe(0);
  });

  it('a waiter may now deliver an accepted order directly; still nothing out of a finished one', async () => {
    const id = await orderIn('CONFIRMED', 1);
    const version = (await stateOf(id))?.version ?? 0;
    expect(await transitionOrder(db.owner, id, 'CONFIRMED', 'DELIVERED', version)).toBe(1);
    await expect(
      transitionOrder(db.owner, id, 'DELIVERED', 'CANCELLED', version + 1, 'x'),
    ).rejects.toMatchObject({ code: 'TF004' });
  });
});
