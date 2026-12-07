import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
  insertOrder,
  randomTokenHash,
  transitionOrder,
} from '../src/testing/index.ts';

/**
 * Concurrency. Every transaction runs on its own connection as the runtime
 * role, started together. A short pg_sleep while the row lock is held forces
 * the transactions to really overlap.
 */

let db: TestDatabase;
let sequence = 0;

beforeAll(async () => {
  db = await createTestDatabase('concurrency');
});

afterAll(async () => {
  await db.drop();
});

/** A fresh venue per test, so numbering always starts from 1. */
const freshVenue = (): Promise<VenueFixture> => {
  sequence += 1;
  return createVenueFixture(db.owner, `C${sequence}`);
};

const consecutive = (count: number): number[] =>
  Array.from({ length: count }, (_, index) => index + 1);
const ascending = (values: number[]): number[] => [...values].sort((x, y) => x - y);

class IntentionalRollback extends Error {}

describe('next_venue_event_seq()', () => {
  it('30 parallel transactions get 30 distinct, consecutive numbers', async () => {
    const venue = await freshVenue();
    const results = await Promise.all(
      consecutive(30).map(() =>
        inContext(db.app, { venueId: venue.venueId }, async (client) => {
          const result = await client.query<{ seq: string }>(
            `SELECT next_venue_event_seq($1) AS seq`,
            [venue.venueId],
          );
          await client.query(`SELECT pg_sleep(0.01)`); // hold the row lock
          return Number(result.rows[0]?.seq);
        }),
      ),
    );
    expect(new Set(results).size).toBe(30);
    expect(ascending(results)).toEqual(consecutive(30));
    const counter = await db.owner.query<{ last_seq: string }>(
      `SELECT last_seq FROM venue_event_counters WHERE venue_id = $1`,
      [venue.venueId],
    );
    expect(counter.rows[0]?.last_seq).toBe('30');
  });

  it('a rollback does not consume a number', async () => {
    const venue = await freshVenue();
    const next = (rollback: boolean) =>
      inContext(db.app, { venueId: venue.venueId }, async (client) => {
        const result = await client.query<{ seq: string }>(
          `SELECT next_venue_event_seq($1) AS seq`,
          [venue.venueId],
        );
        if (rollback) throw new IntentionalRollback();
        return Number(result.rows[0]?.seq);
      });

    expect(await next(false)).toBe(1);
    await expect(next(true)).rejects.toBeInstanceOf(IntentionalRollback);
    await expect(next(true)).rejects.toBeInstanceOf(IntentionalRollback);
    expect(await next(false)).toBe(2);
  });

  it('stays gap-free when commits and rollbacks interleave concurrently', async () => {
    const venue = await freshVenue();
    const outcomes = await Promise.allSettled(
      consecutive(30).map((index) =>
        inContext(db.app, { venueId: venue.venueId }, async (client) => {
          const result = await client.query<{ seq: string }>(
            `SELECT next_venue_event_seq($1) AS seq`,
            [venue.venueId],
          );
          await client.query(`SELECT pg_sleep(0.005)`);
          if (index % 3 === 0) throw new IntentionalRollback();
          return Number(result.rows[0]?.seq);
        }),
      ),
    );
    const committed = outcomes.flatMap((outcome) =>
      outcome.status === 'fulfilled' ? [outcome.value] : [],
    );
    expect(committed).toHaveLength(20);
    expect(ascending(committed)).toEqual(consecutive(20));
  });

  it('venues do not share a sequence', async () => {
    const first = await freshVenue();
    const second = await freshVenue();
    const draw = (venue: VenueFixture) =>
      inContext(db.app, { venueId: venue.venueId }, async (client) => {
        const result = await client.query<{ seq: string }>(
          `SELECT next_venue_event_seq($1) AS seq`,
          [venue.venueId],
        );
        return Number(result.rows[0]?.seq);
      });
    const results = await Promise.all([
      draw(first),
      draw(second),
      draw(first),
      draw(second),
      draw(first),
    ]);
    expect(ascending([results[0], results[2], results[4]] as number[])).toEqual([1, 2, 3]);
    expect(ascending([results[1], results[3]] as number[])).toEqual([1, 2]);
  });
});

describe('order numbers', () => {
  it('20 parallel orders from the same table get the numbers 1..20', async () => {
    const venue = await freshVenue();
    const orders = await Promise.all(
      consecutive(20).map(() =>
        inContext(db.app, { venueId: venue.venueId }, async (client) => {
          const order = await insertOrder(client, venue, { businessDate: '2026-11-01' });
          await client.query(
            `INSERT INTO order_status_history (id, venue_id, order_id, to_status, actor_type, actor_guest_session_id)
             VALUES ($1, $2, $3, 'PENDING', 'GUEST', $4)`,
            [uuidv7(), venue.venueId, order.orderId, venue.guestSessionId],
          );
          const event = await client.query<{ seq: string }>(
            `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload)
             VALUES ($1, $2, next_venue_event_seq($2), 'order.created', 'order', $3, '{}')
             RETURNING seq`,
            [uuidv7(), venue.venueId, order.orderId],
          );
          await client.query(`SELECT pg_sleep(0.01)`);
          return { number: order.number, seq: Number(event.rows[0]?.seq) };
        }),
      ),
    );

    expect(ascending(orders.map((order) => order.number))).toEqual(consecutive(20));
    expect(ascending(orders.map((order) => order.seq))).toEqual(consecutive(20));

    const stored = await db.owner.query<{ number: number }>(
      `SELECT number FROM orders WHERE venue_id = $1 AND business_date = '2026-11-01' ORDER BY number`,
      [venue.venueId],
    );
    expect(stored.rows.map((row) => row.number)).toEqual(consecutive(20));
  });

  it('a failed order does not leave a gap in the numbering', async () => {
    const venue = await freshVenue();
    const place = (valid: boolean) =>
      inContext(db.app, { venueId: venue.venueId }, (client) =>
        // An invalid total fails the deferred check at COMMIT and rolls everything back.
        insertOrder(client, venue, {
          businessDate: '2026-11-02',
          ...(valid ? {} : { totalGross: 1 }),
        }),
      );

    const outcomes = await Promise.allSettled(
      consecutive(20).map((index) => place(index % 2 === 0)),
    );
    const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(rejected).toHaveLength(10);
    for (const outcome of rejected) {
      expect(outcome.reason).toMatchObject({ code: E.TOTALS_MISMATCH });
    }
    const stored = await db.owner.query<{ number: number }>(
      `SELECT number FROM orders WHERE venue_id = $1 AND business_date = '2026-11-02' ORDER BY number`,
      [venue.venueId],
    );
    expect(stored.rows.map((row) => row.number)).toEqual(consecutive(10));
  });

  it('two business days are numbered independently under concurrency', async () => {
    const venue = await freshVenue();
    const orders = await Promise.all(
      consecutive(20).map((index) =>
        inContext(db.app, { venueId: venue.venueId }, (client) =>
          insertOrder(client, venue, {
            businessDate: index % 2 === 0 ? '2026-11-03' : '2026-11-04',
          }),
        ),
      ),
    );
    expect(orders).toHaveLength(20);
    for (const date of ['2026-11-03', '2026-11-04']) {
      const stored = await db.owner.query<{ number: number }>(
        `SELECT number FROM orders WHERE venue_id = $1 AND business_date = $2 ORDER BY number`,
        [venue.venueId, date],
      );
      expect(stored.rows.map((row) => row.number)).toEqual(consecutive(10));
    }
  });
});

describe('compare-and-swap under contention', () => {
  it('4 simultaneous confirms of the same order: exactly one succeeds', async () => {
    const venue = await freshVenue();
    const { orderId } = await insertOrder(db.owner, venue);

    const results = await Promise.all(
      consecutive(4).map(() =>
        inContext(
          db.app,
          { venueId: venue.venueId, userId: venue.waiterUserId },
          async (client) => {
            const updated = await transitionOrder(client, orderId, 'PENDING', 'CONFIRMED', 0);
            if (updated === 1) {
              await client.query(
                `INSERT INTO order_status_history (id, venue_id, order_id, from_status, to_status, actor_type, actor_user_id)
               VALUES ($1, $2, $3, 'PENDING', 'CONFIRMED', 'STAFF', $4)`,
                [uuidv7(), venue.venueId, orderId, venue.waiterUserId],
              );
              await client.query(`SELECT pg_sleep(0.05)`); // keep the row locked while the others wait
            }
            return updated;
          },
        ),
      ),
    );

    expect(ascending(results)).toEqual([0, 0, 0, 1]);
    const order = await db.owner.query(`SELECT status, version FROM orders WHERE id = $1`, [
      orderId,
    ]);
    expect(order.rows[0]).toEqual({ status: 'CONFIRMED', version: 1 });
    const history = await db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM order_status_history WHERE order_id = $1 AND to_status = 'CONFIRMED'`,
      [orderId],
    );
    expect(history.rows[0]?.n).toBe('1');
  });

  it('a confirm racing a cancel: exactly one wins and the order ends in that state', async () => {
    for (let round = 0; round < 5; round += 1) {
      const venue = await freshVenue();
      const { orderId } = await insertOrder(db.owner, venue);
      const attempt = (to: 'CONFIRMED' | 'CANCELLED') =>
        inContext(
          db.app,
          { venueId: venue.venueId, userId: venue.waiterUserId },
          async (client) => {
            const updated = await transitionOrder(client, orderId, 'PENDING', to, 0);
            await client.query(`SELECT pg_sleep(0.01)`);
            return updated === 1 ? to : null;
          },
        );

      const winners = (await Promise.all([attempt('CONFIRMED'), attempt('CANCELLED')])).filter(
        (value) => value !== null,
      );
      expect(winners).toHaveLength(1);
      const order = await db.owner.query<{ status: string; version: number }>(
        `SELECT status, version FROM orders WHERE id = $1`,
        [orderId],
      );
      expect(order.rows[0]).toEqual({ status: winners[0], version: 1 });
    }
  });

  it('a stale writer that skips the WHERE guard is stopped by the trigger (40001)', async () => {
    const venue = await freshVenue();
    const { orderId } = await insertOrder(db.owner, venue);
    // Two writers read version 0, then both write "version = 1" without a WHERE guard.
    const blindWrite = (to: string) =>
      inContext(db.app, { venueId: venue.venueId, userId: venue.waiterUserId }, async (client) => {
        await client.query(`SELECT pg_sleep(0.02)`);
        const result = await client.query(
          `UPDATE orders SET status = $2::order_status, version = 1 WHERE id = $1`,
          [orderId, to],
        );
        await client.query(`SELECT pg_sleep(0.05)`);
        return result.rowCount;
      });

    const outcomes = await Promise.allSettled([blindWrite('CONFIRMED'), blindWrite('CONFIRMED')]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    const failed = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.reason).toMatchObject({ code: E.VERSION_CONFLICT });
    const order = await db.owner.query(`SELECT status, version FROM orders WHERE id = $1`, [
      orderId,
    ]);
    expect(order.rows[0]).toEqual({ status: 'CONFIRMED', version: 1 });
  });
});

describe('other single-winner operations', () => {
  it('two simultaneous acceptances of one invitation: exactly one succeeds', async () => {
    const venue = await freshVenue();
    const invitationId = uuidv7();
    await db.owner.query(
      `INSERT INTO venue_invitations (id, venue_id, email, roles, token_hash, invited_by_user_id, expires_at)
       VALUES ($1, $2, 'race@example.test', '{WAITER}', $3, $4, now() + interval '7 days')`,
      [invitationId, venue.venueId, randomTokenHash(), venue.ownerUserId],
    );

    const results = await Promise.all(
      [venue.waiterUserId, venue.secondWaiterUserId].map((userId) =>
        inContext(db.app, { venueId: venue.venueId, userId }, async (client) => {
          const result = await client.query(
            `UPDATE venue_invitations SET accepted_at = now(), accepted_by_user_id = $2
              WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`,
            [invitationId, userId],
          );
          await client.query(`SELECT pg_sleep(0.03)`);
          return result.rowCount ?? 0;
        }),
      ),
    );
    expect(ascending(results)).toEqual([0, 1]);
  });

  it('simultaneous QR rotations leave exactly one ACTIVE code', async () => {
    const venue = await freshVenue();
    const rotate = () =>
      inContext(db.app, { venueId: venue.venueId, userId: venue.ownerUserId }, async (client) => {
        await client.query(
          `UPDATE qr_codes SET status = 'ROTATED', rotated_at = now() WHERE table_id = $1 AND status = 'ACTIVE'`,
          [venue.tableId],
        );
        await client.query(
          `INSERT INTO qr_codes (id, venue_id, table_id, token_hash, token_prefix) VALUES ($1, $2, $3, $4, 'rot12345')`,
          [uuidv7(), venue.venueId, venue.tableId, randomTokenHash()],
        );
        await client.query(`SELECT pg_sleep(0.02)`);
      });

    const outcomes = await Promise.allSettled(consecutive(5).map(() => rotate()));
    const succeeded = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    expect(succeeded.length).toBeGreaterThanOrEqual(1);
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        expect(outcome.reason).toMatchObject({ code: E.UNIQUE_VIOLATION });
      }
    }
    const active = await db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM qr_codes WHERE table_id = $1 AND status = 'ACTIVE'`,
      [venue.tableId],
    );
    expect(active.rows[0]?.n).toBe('1');
    const total = await db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM qr_codes WHERE table_id = $1`,
      [venue.tableId],
    );
    expect(Number(total.rows[0]?.n)).toBe(1 + succeeded.length);
  });

  it('simultaneous inserts of the same idempotency key: exactly one row', async () => {
    const venue = await freshVenue();
    const key = uuidv7();
    const scope = `guest-session:${venue.guestSessionId}:order.create`;
    const outcomes = await Promise.allSettled(
      consecutive(6).map(() =>
        inContext(db.app, { venueId: venue.venueId }, async (client) => {
          const result = await client.query(
            `INSERT INTO idempotency_keys (id, venue_id, scope, key, request_hash, expires_at)
             VALUES ($1, $2, $3, $4, $5, now() + interval '1 day')
             ON CONFLICT (scope, key) DO NOTHING`,
            [uuidv7(), venue.venueId, scope, key, randomTokenHash()],
          );
          await client.query(`SELECT pg_sleep(0.02)`);
          return result.rowCount ?? 0;
        }),
      ),
    );
    const inserted = outcomes.flatMap((outcome) =>
      outcome.status === 'fulfilled' ? [outcome.value] : [],
    );
    expect(inserted).toHaveLength(6);
    expect(inserted.reduce((total, value) => total + value, 0)).toBe(1);
  });
});

describe('a membership and the platform flag at the same moment (A-195)', () => {
  /** A user with no membership, and a venue to join. */
  async function loner(): Promise<{ userId: string; venueId: string }> {
    const venue = await freshVenue();
    const userId = uuidv7();
    await db.owner.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'Loner')`, [
      userId,
      `loner-${userId}@example.test`,
    ]);
    return { userId, venueId: venue.venueId };
  }

  const joins = (userId: string, venueId: string) =>
    `INSERT INTO venue_members (id, venue_id, user_id, roles) VALUES ('${uuidv7()}', '${venueId}', '${userId}', '{WAITER}')`;
  const promotes = (userId: string) =>
    `UPDATE users SET is_platform_admin = true WHERE id = '${userId}'`;

  /**
   * `first` runs and holds its transaction open while `second` starts (and
   * waits on the user's row), then commits: answers what each one ended with.
   */
  async function race(first: string, second: string): Promise<[string, string]> {
    const one = await db.owner.connect();
    const two = await db.owner.connect();
    const outcome = async (client: typeof one, run: Promise<unknown>) => {
      try {
        await run;
        await client.query('COMMIT');
        return 'committed';
      } catch (error) {
        await client.query('ROLLBACK');
        return (error as { code?: string }).code ?? 'error';
      }
    };
    try {
      await one.query('BEGIN');
      await two.query('BEGIN');
      const firstDone = one.query(first);
      await firstDone.catch(() => undefined);
      const secondRun = two.query(second);
      // Handled at once: its refusal can arrive in the same turn of the event
      // loop as the first's COMMIT, before `outcome` below awaits it.
      void secondRun.catch(() => undefined);
      // The second is blocked on the user's row until the first ends.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const a = await outcome(one, firstDone);
      const b = await outcome(two, secondRun);
      return [a, b];
    } finally {
      one.release();
      two.release();
    }
  }

  const live = async (userId: string) => {
    const result = await db.owner.query<{ admin: boolean; members: number }>(
      `SELECT u.is_platform_admin AS admin,
              (SELECT count(*)::int FROM venue_members m WHERE m.user_id = u.id AND m.deleted_at IS NULL) AS members
         FROM users u WHERE u.id = $1`,
      [userId],
    );
    return result.rows[0];
  };

  it('the membership first: the flag that waited for it is refused', async () => {
    const { userId, venueId } = await loner();
    expect(await race(joins(userId, venueId), promotes(userId))).toEqual(['committed', 'TF017']);
    expect(await live(userId)).toEqual({ admin: false, members: 1 });
  });

  it('the flag first: the membership that waited for it is refused', async () => {
    const { userId, venueId } = await loner();
    expect(await race(promotes(userId), joins(userId, venueId))).toEqual(['committed', 'TF017']);
    expect(await live(userId)).toEqual({ admin: true, members: 0 });
  });

  it('started together, ten times: never both', async () => {
    for (let round = 0; round < 10; round += 1) {
      const { userId, venueId } = await loner();
      const attempt = async (sql: string) => {
        const client = await db.owner.connect();
        try {
          await client.query('BEGIN');
          await client.query(sql);
          await client.query('SELECT pg_sleep(0.02)');
          await client.query('COMMIT');
          return 'committed';
        } catch (error) {
          await client.query('ROLLBACK');
          return (error as { code?: string }).code ?? 'error';
        } finally {
          client.release();
        }
      };
      const outcomes = await Promise.all([
        attempt(joins(userId, venueId)),
        attempt(promotes(userId)),
      ]);
      expect(outcomes.filter((outcome) => outcome === 'committed')).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome === E.PLATFORM_ADMIN_MEMBERSHIP)).toHaveLength(1);
      const state = await live(userId);
      expect(state?.admin === true && state.members > 0).toBe(false);
    }
  });
});
