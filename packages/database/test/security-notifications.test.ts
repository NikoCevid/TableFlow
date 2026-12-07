import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inContext,
  inRolledBackContext,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/**
 * A-204: security notifications are written with their event by the runtime
 * role (its user's own rows only), and delivered at least once through two
 * SECURITY DEFINER functions with a lease. Kept 30 days after the event,
 * removed by the worker's cleanup.
 */

let db: TestDatabase;
let a: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('security_notifications');
  a = await createVenueFixture(db.owner, 'A');
});

afterAll(async () => {
  await db.drop();
});

beforeEach(async () => {
  await db.owner.query('DELETE FROM security_notifications');
});

const PERMISSION_DENIED = '42501';

const asUser = (userId: string, sql: string, params: unknown[] = []) =>
  inContext(db.app, { userId }, (client) => client.query(sql, params));

const enqueue = (userId: string, kind = 'NEW_DEVICE', device = 'phone/safari') =>
  asUser(
    userId,
    `INSERT INTO security_notifications (id, user_id, kind, device) VALUES ($1, $2, $3, $4)`,
    [uuidv7(), userId, kind, device],
  );

const claim = async (limit = 50) =>
  (
    await db.app.query<{
      id: string;
      email: string;
      kind: string;
      device: string;
      occurred_at: Date;
    }>('SELECT * FROM auth_claim_security_notifications($1)', [limit])
  ).rows;

const markSent = async (id: string) =>
  (
    await db.app.query<{ ok: boolean }>('SELECT auth_mark_security_notification_sent($1) AS ok', [
      id,
    ])
  ).rows[0]?.ok;

describe('writing a notification (runtime role)', () => {
  it('its own user only, born unsent, with a known kind and a device from the closed list', async () => {
    await enqueue(a.ownerUserId);
    expect(
      await sqlStateOfRejection(
        asUser(
          a.ownerUserId,
          `INSERT INTO security_notifications (id, user_id, kind, device) VALUES ($1, $2, 'NEW_DEVICE', 'phone/safari')`,
          [uuidv7(), a.secondWaiterUserId],
        ),
      ),
    ).toBe(PERMISSION_DENIED);
    expect(
      await sqlStateOfRejection(
        asUser(
          a.ownerUserId,
          `INSERT INTO security_notifications (id, user_id, kind, device, sent_at, claimed_at)
           VALUES ($1, $2, 'NEW_DEVICE', 'phone/safari', now(), now())`,
          [uuidv7(), a.ownerUserId],
        ),
      ),
    ).toBe(E.INVALID_INITIAL_ORDER);
    for (const [kind, device] of [
      ['LOGIN', 'phone/safari'],
      ['NEW_DEVICE', 'Mozilla/5.0 (iPhone)'],
      ['NEW_DEVICE', '203.0.113.7'],
    ] as const) {
      expect(await sqlStateOfRejection(enqueue(a.ownerUserId, kind, device)), kind + device).toBe(
        E.CHECK_VIOLATION,
      );
    }
  });

  it('sees only its own rows, and never changes or deletes them', async () => {
    await enqueue(a.ownerUserId);
    await enqueue(a.secondWaiterUserId);
    const own = await inRolledBackContext(db.app, { userId: a.ownerUserId }, (client) =>
      client.query('SELECT user_id FROM security_notifications'),
    );
    expect(own.rows.map((row: { user_id: string }) => row.user_id)).toEqual([a.ownerUserId]);
    for (const sql of [
      `UPDATE security_notifications SET sent_at = now()`,
      `DELETE FROM security_notifications`,
    ]) {
      expect(
        await sqlStateOfRejection(
          inRolledBackContext(db.app, { userId: a.ownerUserId }, (client) => client.query(sql)),
        ),
        sql,
      ).toBe(PERMISSION_DENIED);
    }
  });

  it('the worker reaches neither the table nor the delivery, only the cleanup', async () => {
    for (const sql of [
      'SELECT * FROM security_notifications',
      'SELECT * FROM auth_claim_security_notifications(1)',
      `SELECT auth_mark_security_notification_sent('${uuidv7()}')`,
    ]) {
      expect(await sqlStateOfRejection(db.worker.query(sql)), sql).toBe(PERMISSION_DENIED);
    }
    expect(
      await sqlStateOfRejection(db.app.query('SELECT cleanup_security_notifications(10)')),
    ).toBe(PERMISSION_DENIED);
  });
});

describe('delivering (claim with a lease, mark sent)', () => {
  it('claims with the address read now, once within the lease, and marks sent once', async () => {
    await enqueue(a.ownerUserId, 'PASSWORD_CHANGED', 'computer/firefox');
    const [first] = await claim();
    const email = (
      await db.owner.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [
        a.ownerUserId,
      ])
    ).rows[0]?.email;
    expect(first).toMatchObject({ email, kind: 'PASSWORD_CHANGED', device: 'computer/firefox' });
    // Leased: another instance does not take it.
    expect(await claim()).toEqual([]);
    expect(await markSent(first!.id)).toBe(true);
    expect(await markSent(first!.id)).toBe(false);
    // Lease over: a sent one is still never taken again.
    await db.owner.query(
      `UPDATE security_notifications SET claimed_at = now() - interval '10 minutes'`,
    );
    expect(await claim()).toEqual([]);
  });

  it('a delivery that died is taken again after the lease, and given up after 5 attempts', async () => {
    await enqueue(a.ownerUserId);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect(await claim(), `attempt ${String(attempt)}`).toHaveLength(1);
      await db.owner.query(
        `UPDATE security_notifications SET claimed_at = now() - interval '10 minutes'`,
      );
    }
    expect(await claim()).toEqual([]);
  });

  it('nothing for a disabled user or one older than a day; the claim deletes nothing', async () => {
    await enqueue(a.waiterUserId);
    await db.owner.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [a.waiterUserId]);
    await enqueue(a.secondWaiterUserId);
    await db.owner.query(
      `UPDATE security_notifications SET occurred_at = now() - interval '2 days' WHERE user_id = $1`,
      [a.secondWaiterUserId],
    );
    await enqueue(a.ownerUserId);
    await db.owner.query(
      `UPDATE security_notifications SET occurred_at = now() - interval '31 days' WHERE user_id = $1`,
      [a.ownerUserId],
    );
    expect(await claim()).toEqual([]);
    const left = await db.owner.query<{ user_id: string }>(
      'SELECT user_id FROM security_notifications ORDER BY user_id',
    );
    // Retention is the worker's cleanup (below), not the delivery's.
    expect(left.rows.map((row) => row.user_id).sort()).toEqual(
      [a.secondWaiterUserId, a.ownerUserId, a.waiterUserId].sort(),
    );
    await db.owner.query(`UPDATE users SET status = 'ACTIVE' WHERE id = $1`, [a.waiterUserId]);
  });

  it('validates the limit', async () => {
    for (const limit of [0, 501]) {
      expect(
        await sqlStateOfRejection(
          db.app.query('SELECT * FROM auth_claim_security_notifications($1)', [limit]),
        ),
      ).toBe('22023');
    }
  });
});

describe("retention (the worker's cleanup)", () => {
  const cleanup = async (limit: number) =>
    Number(
      (
        await db.worker.query<{ n: string }>('SELECT cleanup_security_notifications($1) AS n', [
          limit,
        ])
      ).rows[0]?.n,
    );

  it('removes rows 30 days after their event, sent or not, in batches, and nothing younger', async () => {
    for (let i = 0; i < 3; i += 1) await enqueue(a.ownerUserId);
    await enqueue(a.secondWaiterUserId);
    await enqueue(a.waiterUserId);
    // The owner's three are 31 days old, one of them sent; the manager's is 29.
    await db.owner.query(
      `UPDATE security_notifications SET occurred_at = now() - interval '31 days' WHERE user_id = $1`,
      [a.ownerUserId],
    );
    await db.owner.query(
      `UPDATE security_notifications SET claimed_at = now(), sent_at = now()
        WHERE id = (SELECT id FROM security_notifications WHERE user_id = $1 LIMIT 1)`,
      [a.ownerUserId],
    );
    await db.owner.query(
      `UPDATE security_notifications SET occurred_at = now() - interval '29 days' WHERE user_id = $1`,
      [a.secondWaiterUserId],
    );
    expect(await cleanup(2)).toBe(2);
    expect(await cleanup(2)).toBe(1);
    expect(await cleanup(2)).toBe(0);
    const left = await db.owner.query<{ user_id: string }>(
      'SELECT user_id FROM security_notifications',
    );
    expect(left.rows.map((row) => row.user_id).sort()).toEqual(
      [a.secondWaiterUserId, a.waiterUserId].sort(),
    );
  });

  it('validates the limit', async () => {
    for (const limit of [0, 100_001]) {
      expect(
        await sqlStateOfRejection(
          db.worker.query('SELECT cleanup_security_notifications($1)', [limit]),
        ),
      ).toBe('22023');
    }
  });
});
