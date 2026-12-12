import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/common/security/tokens.ts';
import { GuestSessionService } from '../src/modules/guest/guest-session.service.ts';
import {
  API,
  type SeatedGuest,
  type TestApp,
  type VenueWithUsers,
  auditActions,
  browser,
  createTable,
  createTestApp,
  createVenue,
  guestCookieOf,
  placeOrder,
  scan,
  seatGuest,
  setupAgent,
  signIn,
} from './support/harness.ts';

/**
 * A-212 part D: orders for an empty table.
 *  - a guest session ends after the venue's idle limit without activity (and
 *    still after its lifetime), unless an order of it is still in play;
 *  - "Nema nikoga za stolom" (NOBODY_AT_TABLE) ends exactly the session that
 *    sent the order, and its guest is told why;
 *  - nobody is blocked by address: the same phone scans again and orders.
 */

let t: TestApp;
let venue: VenueWithUsers;
let owner: supertest.Agent;
let waiter: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'empty_table' });
  venue = await createVenue(t, 'Empty');
  owner = await signIn(t, venue.owner.email);
  waiter = await signIn(t, venue.waiter.email);
});

afterAll(async () => {
  await t.close();
});

const session = (guest: supertest.Agent) => guest.get(`${API}/guest/session`);

async function order(guest: SeatedGuest): Promise<string> {
  const response = await placeOrder(guest.agent, {
    items: [{ productId: venue.secondProductId, quantity: 1 }],
    expectedTotal: 320,
  });
  expect(response.status).toBe(201);
  return response.body.id as string;
}

async function cancel(orderId: string, reasonCode: string, reason?: string) {
  const path = `${API}/venues/${venue.venueId}/orders/${orderId}`;
  const etag = (await waiter.get(path)).headers.etag ?? '"0"';
  return waiter
    .post(`${path}/transitions`)
    .set(browser)
    .set('If-Match', etag)
    .send({ to: 'CANCELLED', reasonCode, ...(reason === undefined ? {} : { reason }) });
}

async function setIdleMinutes(minutes: number) {
  const path = `${API}/venues/${venue.venueId}`;
  const setup = await setupAgent(t);
  const etag = (await setup.get(path)).headers.etag ?? '';
  const response = await setup
    .patch(path)
    .set(browser)
    .set('If-Match', etag)
    .send({ guestSessionIdleMinutes: minutes });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.guestSessionIdleMinutes).toBe(minutes);
}

const sessionRows = async (tableId: string) =>
  (
    await t.db.owner.query<{ id: string; status: string; ended_reason: string | null }>(
      `SELECT id, status, ended_reason FROM guest_sessions WHERE table_id = $1 ORDER BY id`,
      [tableId],
    )
  ).rows;

describe('the idle limit', () => {
  it('ends a session after 10 minutes without activity (the default since A-213); the guest is told why', async () => {
    const guest = await seatGuest(t, venue.venueId);
    t.clock.advanceMinutes(9);
    expect((await session(guest.agent)).status).toBe(200);

    // 9 minutes again from that last activity: still alive.
    t.clock.advanceMinutes(9);
    expect((await session(guest.agent)).status).toBe(200);

    t.clock.advanceMinutes(11);
    const ended = await session(guest.agent);
    expect(ended.status).toBe(401);
    expect(ended.body.error).toMatchObject({
      code: 'SESSION_EXPIRED',
      details: { reason: 'idle' },
    });
    // The cookie is cleared with the answer that says why.
    expect(String(ended.headers['set-cookie'])).toMatch(/tf_guest=;/);
    // Nothing is written when it happens: the session is simply idle.
    expect((await sessionRows(guest.table.id))[0]).toMatchObject({
      status: 'ACTIVE',
      ended_reason: null,
    });

    // The same phone (the same address) scans again and orders: nobody is blocked.
    expect((await scan(t, guest.table.token, guest.agent)).status).toBe(201);
    await order(guest);
  });

  it('activity keeps it, up to its lifetime (3 hours), which still ends it', async () => {
    const guest = await seatGuest(t, venue.venueId);
    for (let minutes = 8; minutes < 180; minutes += 8) {
      t.clock.advanceMinutes(8);
      expect((await session(guest.agent)).status, `after ${String(minutes)} min`).toBe(200);
    }
    t.clock.advanceMinutes(5);
    const ended = await session(guest.agent);
    expect(ended.status).toBe(401);
    expect(ended.body.error.code).toBe('SESSION_EXPIRED');
    // The lifetime is its own reason: the guest is told the session is over.
    expect(ended.body.error.details).toEqual({ reason: 'lifetime' });
    expect(String(ended.headers['set-cookie'])).toMatch(/tf_guest=;/);
    // Only the first answer says why; the same phone scans again and orders.
    expect((await scan(t, guest.table.token, guest.agent)).status).toBe(201);
    await order(guest);
  });

  it("the lifetime is the venue's setting, and ends a session even with an order in play", async () => {
    await t.db.owner.query('UPDATE venues SET guest_session_ttl_minutes = 60 WHERE id = $1', [
      venue.venueId,
    ]);
    try {
      const guest = await seatGuest(t, venue.venueId);
      await order(guest);
      t.clock.advanceMinutes(59);
      expect((await session(guest.agent)).status).toBe(200);
      t.clock.advanceMinutes(2);
      const ended = await session(guest.agent);
      expect(ended.status).toBe(401);
      expect(ended.body.error.details).toEqual({ reason: 'lifetime' });
    } finally {
      await t.db.owner.query('UPDATE venues SET guest_session_ttl_minutes = 180 WHERE id = $1', [
        venue.venueId,
      ]);
    }
  });

  it("is the venue's setting (10–180 minutes), checked by the API and the database", async () => {
    await setIdleMinutes(30);
    try {
      const guest = await seatGuest(t, venue.venueId);
      t.clock.advanceMinutes(29);
      expect((await session(guest.agent)).status).toBe(200);
      t.clock.advanceMinutes(31);
      expect((await session(guest.agent)).status).toBe(401);

      const path = `${API}/venues/${venue.venueId}`;
      const setup = await setupAgent(t);
      for (const minutes of [9, 181]) {
        const etag = (await setup.get(path)).headers.etag ?? '';
        const refused = await setup
          .patch(path)
          .set(browser)
          .set('If-Match', etag)
          .send({ guestSessionIdleMinutes: minutes });
        expect(refused.status).toBe(422);
      }
      await expect(
        t.db.owner.query('UPDATE venues SET guest_session_idle_minutes = 9 WHERE id = $1', [
          venue.venueId,
        ]),
      ).rejects.toThrow(/venues_guest_session_idle_range/);
      // Only the platform changes it (A-213): neither a waiter nor the owner.
      const etag = (await owner.get(path)).headers.etag ?? '';
      for (const staff of [waiter, owner]) {
        const refused = await staff
          .patch(path)
          .set(browser)
          .set('If-Match', etag)
          .send({ guestSessionIdleMinutes: 60 });
        expect(refused.status).toBe(403);
      }
    } finally {
      await setIdleMinutes(10);
    }
  });

  it('an order the venue is still dealing with keeps the session; once it is done, idle ends it', async () => {
    const guest = await seatGuest(t, venue.venueId);
    const orderId = await order(guest);
    t.clock.advanceMinutes(45);
    // Pending all this time: the guest is following it.
    expect((await session(guest.agent)).status).toBe(200);

    expect((await cancel(orderId, 'SOLD_OUT')).status).toBe(200);
    t.clock.advanceMinutes(31);
    const ended = await session(guest.agent);
    expect(ended.status).toBe(401);
    expect(ended.body.error.details).toEqual({ reason: 'idle' });
  });

  it("the server's re-check of an open connection is not the guest's activity", async () => {
    const guest = await seatGuest(t, venue.venueId);
    const cookie = guestCookieOf(await scan(t, guest.table.token, t.request()));
    const hash = sha256Hex(cookie ?? '');
    const sessions = t.app.get(GuestSessionService);
    const lastSeen = async () =>
      (
        await t.db.owner.query<{ last_seen_at: Date }>(
          'SELECT last_seen_at FROM guest_sessions WHERE token_hash = $1',
          [hash],
        )
      ).rows[0]?.last_seen_at.getTime();
    const before = await lastSeen();
    t.clock.advanceMinutes(8);
    expect((await sessions.resolveTokenHash(hash, { touch: false })).ok).toBe(true);
    expect(await lastSeen()).toBe(before);
    t.clock.advanceMinutes(3);
    expect(await sessions.resolveTokenHash(hash, { touch: false })).toEqual({
      ok: false,
      problem: 'expired',
      reason: 'idle',
    });
  });
});

describe('"Nema nikoga za stolom"', () => {
  it('rejecting with it ends exactly the session that sent the order, audited; the guest is told why', async () => {
    const table = await createTable(await setupAgent(t), venue.venueId);
    const sender = await seatGuest(t, venue.venueId, table);
    const neighbour = await seatGuest(t, venue.venueId, table);
    const orderId = await order(sender);
    const kept = await order(neighbour);

    const rejected = await cancel(orderId, 'NOBODY_AT_TABLE');
    expect(rejected.status).toBe(200);
    expect(rejected.body.order).toMatchObject({
      status: 'CANCELLED',
      cancelReasonCode: 'NOBODY_AT_TABLE',
    });

    const told = await session(sender.agent);
    expect(told.status).toBe(401);
    expect(told.body.error).toMatchObject({
      code: 'SESSION_EXPIRED',
      details: { reason: 'nobody_at_table' },
    });
    // The other guest at the same table keeps their session and their order.
    expect((await session(neighbour.agent)).status).toBe(200);
    const neighbourOrder = await neighbour.agent.get(`${API}/guest/orders/${kept}`);
    expect(neighbourOrder.body.status).toBe('PENDING');

    const rows = await sessionRows(table.id);
    expect(rows.filter((row) => row.status === 'REVOKED')).toEqual([
      expect.objectContaining({ ended_reason: 'nobody_at_table' }),
    ]);
    const audit = await t.db.owner.query<{
      action: string;
      actor_user_id: string;
      after: Record<string, unknown>;
    }>(
      `SELECT action, actor_user_id, after FROM audit_logs
        WHERE action = 'guest_session.ended' AND after->>'order_id' = $1`,
      [orderId],
    );
    expect(audit.rows).toEqual([
      {
        action: 'guest_session.ended',
        actor_user_id: venue.waiter.id,
        after: {
          status: 'REVOKED',
          reason: 'nobody_at_table',
          order_id: orderId,
          subject: { order: expect.any(Number) as unknown, table: expect.any(Object) as unknown },
        },
      },
    ]);

    // Nobody is blocked: the same phone scans again and may order again.
    expect((await scan(t, table.token, sender.agent)).status).toBe(201);
    await order(sender);
  });

  it('another reason ends nothing; a second rejection of the same session writes nothing more', async () => {
    const guest = await seatGuest(t, venue.venueId);
    const first = await order(guest);
    const second = await order(guest);
    const third = await order(guest);
    expect((await cancel(first, 'ASK_STAFF')).status).toBe(200);
    expect((await session(guest.agent)).status).toBe(200);

    expect((await cancel(second, 'NOBODY_AT_TABLE')).status).toBe(200);
    // The session's last order is still on the board; the waiter may reject it the same way.
    expect((await cancel(third, 'NOBODY_AT_TABLE')).status).toBe(200);
    const ended = await auditActions(
      t,
      `action = 'guest_session.ended' AND entity_id = (SELECT guest_session_id FROM orders WHERE id = $1)`,
      [third],
    );
    expect(ended).toEqual(['guest_session.ended']);
  });

  it('may cancel an accepted order too (with the staff note A-04 asks for)', async () => {
    const guest = await seatGuest(t, venue.venueId);
    const orderId = await order(guest);
    const path = `${API}/venues/${venue.venueId}/orders/${orderId}`;
    const etag = (await waiter.get(path)).headers.etag ?? '"0"';
    expect(
      (
        await waiter
          .post(`${path}/transitions`)
          .set(browser)
          .set('If-Match', etag)
          .send({ to: 'CONFIRMED' })
      ).status,
    ).toBe(200);
    expect((await cancel(orderId, 'NOBODY_AT_TABLE')).status).toBe(422);
    expect((await cancel(orderId, 'NOBODY_AT_TABLE', 'Odnio piće, stol prazan.')).status).toBe(200);
    expect((await session(guest.agent)).body.error.details).toEqual({ reason: 'nobody_at_table' });
  });

  it('the database keeps the reason only on an ended session, and only a known one', async () => {
    const guest = await seatGuest(t, venue.venueId);
    const [row] = await sessionRows(guest.table.id);
    await expect(
      t.db.owner.query(`UPDATE guest_sessions SET ended_reason = 'nobody_at_table' WHERE id = $1`, [
        row?.id,
      ]),
    ).rejects.toThrow(/guest_sessions_ended_reason_valid/);
    await expect(
      t.db.owner.query(
        `UPDATE guest_sessions SET status = 'REVOKED', ended_reason = 'idle' WHERE id = $1`,
        [row?.id],
      ),
    ).rejects.toThrow(/guest_sessions_ended_reason_valid/);
    // An unknown reason code on an order is refused as before.
    const orderId = await order(guest);
    expect((await cancel(orderId, 'NOBODY_HERE')).status).toBe(422);
  });
});
