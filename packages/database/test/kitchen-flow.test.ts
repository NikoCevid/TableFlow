import { readFileSync } from 'node:fs';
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
 * A-205 phase 2a: an order keeps the flow it was created with; a kitchen step
 * taken outside the kitchen is marked in the history; and the rollout that
 * turns phase 1's kitchen features off, with a SYSTEM audit entry per venue.
 */

let db: TestDatabase;
let a: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('kitchen_flow');
  a = await createVenueFixture(db.owner, 'A');
});

afterAll(async () => {
  await db.drop();
});

const PERMISSION_DENIED = '42501';

/** An order (with its one line, in one transaction: totals are checked at commit). */
async function order(kitchenFlow: boolean): Promise<string> {
  const id = uuidv7();
  const client = await db.owner.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency, total_gross, kitchen_flow)
       VALUES ($1, $2, $3, $4, CURRENT_DATE, next_order_number($2, CURRENT_DATE), 'EUR', 250, $5)`,
      [id, a.venueId, a.tableId, a.guestSessionId, kitchenFlow],
    );
    await client.query(
      `INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                unit_price_gross, quantity, line_total_gross)
       VALUES ($1, $2, $3, $4, 'Espresso', 250, 1, 250)`,
      [uuidv7(), a.venueId, id, a.productId],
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

describe('an order keeps the flow it was created with', () => {
  it('a café order by default; set when made, never changed, by anyone', async () => {
    const cafe = await order(false);
    const kitchen = await order(true);
    const rows = await db.owner.query<{ id: string; kitchen_flow: boolean }>(
      'SELECT id, kitchen_flow FROM orders WHERE id = ANY($1::uuid[])',
      [[cafe, kitchen]],
    );
    expect(Object.fromEntries(rows.rows.map((row) => [row.id, row.kitchen_flow]))).toEqual({
      [cafe]: false,
      [kitchen]: true,
    });
    expect(
      await sqlStateOfRejection(
        db.owner.query(
          'UPDATE orders SET kitchen_flow = true, version = version + 1 WHERE id = $1',
          [cafe],
        ),
      ),
    ).toBe(E.IMMUTABLE_COLUMN);
    expect(
      await sqlStateOfRejection(
        inRolledBackContext(db.app, { venueId: a.venueId }, (client) =>
          client.query(
            'UPDATE orders SET kitchen_flow = false, version = version + 1 WHERE id = $1',
            [kitchen],
          ),
        ),
      ),
    ).toBe(PERMISSION_DENIED);
  });

  it('a default order (the column not named) is a café order', async () => {
    const id = uuidv7();
    const client = await db.owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number, currency, total_gross)
         VALUES ($1, $2, $3, $4, CURRENT_DATE, next_order_number($2, CURRENT_DATE), 'EUR', 250)`,
        [id, a.venueId, a.tableId, a.guestSessionId],
      );
      await client.query(
        `INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                  unit_price_gross, quantity, line_total_gross)
         VALUES ($1, $2, $3, $4, 'Espresso', 250, 1, 250)`,
        [uuidv7(), a.venueId, id, a.productId],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const row = await db.owner.query<{ kitchen_flow: boolean }>(
      'SELECT kitchen_flow FROM orders WHERE id = $1',
      [id],
    );
    expect(row.rows[0]?.kitchen_flow).toBe(false);
  });
});

/** The status a step comes from. */
const FROM: Record<string, string> = {
  CONFIRMED: 'PENDING',
  IN_PREPARATION: 'CONFIRMED',
  READY: 'IN_PREPARATION',
  DELIVERED: 'READY',
};

describe('a kitchen step outside the kitchen is marked in the history', () => {
  it('only on a step into preparation or ready', async () => {
    const id = await order(true);
    const insert = (to: string, outside: boolean) =>
      db.owner.query(
        `INSERT INTO order_status_history (id, venue_id, order_id, from_status, to_status, actor_type, actor_user_id, outside_kitchen)
         VALUES ($1, $2, $3, $7::order_status, $4::order_status, 'STAFF', $5, $6)`,
        [uuidv7(), a.venueId, id, to, a.managerUserId, outside, FROM[to]],
      );
    await insert('IN_PREPARATION', true);
    await insert('READY', true);
    await insert('DELIVERED', false);
    expect(await sqlStateOfRejection(insert('DELIVERED', true))).toBe(E.CHECK_VIOLATION);
    expect(await sqlStateOfRejection(insert('CONFIRMED', true))).toBe(E.CHECK_VIOLATION);
  });
});

describe("the rollout (the migration's last statement)", () => {
  it('turns kitchen_flow and stations off in every venue, one SYSTEM audit entry each; the rest stays', async () => {
    const b = await createVenueFixture(db.owner, 'B');
    await db.owner.query(
      `INSERT INTO venue_features (venue_id, feature) VALUES
         ($1, 'kitchen_flow'), ($1, 'stations'), ($1, 'allergens'), ($2, 'kitchen_flow')`,
      [a.venueId, b.venueId],
    );
    const migration = readFileSync(
      new URL('../prisma/migrations/20261201120000_kitchen_flow/migration.sql', import.meta.url),
      'utf8',
    );
    const rollout = migration.slice(migration.indexOf('WITH removed AS ('));
    expect(rollout).toContain('DELETE FROM venue_features');
    await db.owner.query(rollout);

    const left = await db.owner.query<{ venue_id: string; feature: string }>(
      'SELECT venue_id, feature FROM venue_features WHERE venue_id = ANY($1::uuid[])',
      [[a.venueId, b.venueId]],
    );
    expect(left.rows).toEqual([{ venue_id: a.venueId, feature: 'allergens' }]);
    const audits = await db.owner.query<{ venue_id: string; actor_type: string; after: unknown }>(
      `SELECT venue_id, actor_type, after FROM audit_logs
        WHERE action = 'venue.feature_disabled' ORDER BY venue_id`,
    );
    expect(audits.rows).toEqual(
      [
        {
          venue_id: a.venueId,
          actor_type: 'SYSTEM',
          after: { reason: 'phase_2_rollout', removed: ['kitchen_flow', 'stations'] },
        },
        {
          venue_id: b.venueId,
          actor_type: 'SYSTEM',
          after: { reason: 'phase_2_rollout', removed: ['kitchen_flow'] },
        },
      ].sort((x, y) => x.venue_id.localeCompare(y.venue_id)),
    );
    // Run again: nothing left to remove, nothing audited twice.
    await db.owner.query(rollout);
    const again = await db.owner.query(
      `SELECT 1 FROM audit_logs WHERE action = 'venue.feature_disabled'`,
    );
    expect(again.rowCount).toBe(2);
  });
});
