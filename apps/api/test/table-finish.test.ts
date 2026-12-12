import { insertOrder, transitionOrder } from '@tableflow/database/testing';
import { uuidv7 } from '@tableflow/shared';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  type CreatedTable,
  type SeatedGuest,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTable,
  createTestApp,
  createVenue,
  placeOrder,
  seatGuest,
  setupAgent,
  signIn,
} from './support/harness.ts';

/**
 * A-212 part C, 10: "Dovršeno" for a table. Every accepted order of the table
 * is delivered, its guest sessions end (one still following a waiting order is
 * kept), in one transaction, once per Idempotency-Key.
 */

let t: TestApp;
let venue: VenueWithUsers;
let other: VenueWithUsers;
let waiter: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'table_finish' });
  venue = await createVenue(t, 'Finish');
  other = await createVenue(t, 'Elsewhere');
  waiter = await signIn(t, venue.waiter.email);
});

afterAll(async () => {
  await t.close();
});

const finish = (
  agent: supertest.Agent,
  table: { id: string },
  /** Null: no Idempotency-Key at all. */
  key: string | null = uuidv7(),
  venueId = venue.venueId,
) => {
  const request = agent.post(`${API}/venues/${venueId}/tables/${table.id}/finish`).set(browser);
  return key === null ? request : request.set('Idempotency-Key', key);
};

async function order(guest: SeatedGuest): Promise<string> {
  const response = await placeOrder(guest.agent, {
    items: [{ productId: venue.secondProductId, quantity: 1 }],
    expectedTotal: 320,
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return (response.body as { id: string }).id;
}

async function accept(orderId: string): Promise<void> {
  const response = await waiter
    .post(`${API}/venues/${venue.venueId}/orders/${orderId}/transitions`)
    .set(browser)
    .set('If-Match', '"0"')
    .send({ to: 'CONFIRMED' });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
}

const statusOf = async (orderId: string) =>
  (await t.db.owner.query<{ status: string }>('SELECT status FROM orders WHERE id = $1', [orderId]))
    .rows[0]?.status;

const sessionsOf = async (table: CreatedTable) =>
  (
    await t.db.owner.query<{ id: string; status: string; ended_reason: string | null }>(
      `SELECT id, status, ended_reason FROM guest_sessions WHERE table_id = $1 ORDER BY id`,
      [table.id],
    )
  ).rows;

const auditOf = async (action: string, entityIds: readonly string[]) =>
  (
    await t.db.owner.query<{
      entity_id: string;
      actor_type: string;
      actor_user_id: string | null;
      after: Record<string, unknown>;
    }>(
      `SELECT entity_id, actor_type, actor_user_id, after FROM audit_logs
        WHERE action = $1 AND entity_id = ANY($2::uuid[]) ORDER BY created_at, id`,
      [action, entityIds],
    )
  ).rows;

const eventsOf = async (ids: readonly string[]) =>
  (
    await t.db.owner.query<{
      type: string;
      aggregate_id: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT type, aggregate_id, payload FROM outbox_events
        WHERE aggregate_id = ANY($1::uuid[]) AND type IN ('order.delivered', 'table.finished')
        ORDER BY seq`,
      [ids],
    )
  ).rows;

describe('POST /venues/:venueId/tables/:tableId/finish ("Dovršeno")', () => {
  it('delivers every accepted order, ends the sessions, keeps a guest still waiting', async () => {
    const table = await createTable(await setupAgent(t), venue.venueId);
    const first = await seatGuest(t, venue.venueId, table);
    const second = await seatGuest(t, venue.venueId, table);
    const waiting = await seatGuest(t, venue.venueId, table);
    const a = await order(first);
    const b = await order(second);
    const c = await order(waiting);
    await accept(a);
    await accept(b);

    const done = await finish(waiter, table);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ tableId: table.id, stillWaiting: 1, sessionsEnded: 2 });
    const delivered = done.body.delivered as { id: string; status: string }[];
    expect(delivered.map((o) => [o.id, o.status])).toEqual([
      [a, 'DELIVERED'],
      [b, 'DELIVERED'],
    ]);
    // The waiting order is not touched: the table stays new.
    expect(await statusOf(c)).toBe('PENDING');

    // The sessions: the two guests' ended, the one following a waiting order kept.
    const sessions = await sessionsOf(table);
    expect(sessions.filter((s) => s.status === 'ACTIVE')).toHaveLength(1);
    expect(sessions.filter((s) => s.status === 'REVOKED').map((s) => s.ended_reason)).toEqual([
      'table_finished',
      'table_finished',
    ]);
    for (const guest of [first, second]) {
      const ended = await guest.agent.get(`${API}/guest/session`);
      expect(ended.status).toBe(401);
      expect(ended.body.error.details).toEqual({ reason: 'table_finished' });
    }
    expect((await waiting.agent.get(`${API}/guest/session`)).status).toBe(200);

    // History: the waiter's step to DELIVERED.
    const history = await t.db.owner.query<{ from_status: string; actor_user_id: string }>(
      `SELECT from_status, actor_user_id FROM order_status_history
        WHERE order_id = $1 AND to_status = 'DELIVERED'`,
      [a],
    );
    expect(history.rows).toEqual([{ from_status: 'CONFIRMED', actor_user_id: venue.waiter.id }]);

    // Audit: the table by the waiter; each ended session by the system, because of the waiter.
    expect(await auditOf('table.finished', [table.id])).toEqual([
      {
        entity_id: table.id,
        actor_type: 'STAFF',
        actor_user_id: venue.waiter.id,
        after: {
          delivered: [a, b],
          still_waiting: 1,
          still_accepted: 0,
          sessions_ended: 2,
          subject: { table: { number: table.number, name: null } },
        },
      },
    ]);
    const ended = sessions.filter((s) => s.status === 'REVOKED').map((s) => s.id);
    const sessionAudit = await auditOf('guest_session.ended', ended);
    expect(sessionAudit).toHaveLength(2);
    for (const entry of sessionAudit) {
      expect(entry).toMatchObject({
        actor_type: 'SYSTEM',
        actor_user_id: null,
        after: { reason: 'table_finished', table_id: table.id, caused_by: venue.waiter.id },
      });
    }

    // Events: each order to its guest, then one for the table (staff only).
    const events = await eventsOf([a, b, table.id]);
    expect(events.map((e) => [e.type, e.aggregate_id])).toEqual([
      ['order.delivered', a],
      ['order.delivered', b],
      ['table.finished', table.id],
    ]);
    expect(events[0]?.payload).toMatchObject({ status: 'DELIVERED' });
  });

  it('the same key again answers the same and changes nothing; a new key finds nothing more', async () => {
    const table = await createTable(await setupAgent(t), venue.venueId);
    const guest = await seatGuest(t, venue.venueId, table);
    const a = await order(guest);
    await accept(a);
    const key = uuidv7();
    const first = await finish(waiter, table, key);
    expect(first.status).toBe(200);
    const again = await finish(waiter, table, key);
    expect(again.status).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
    expect(await auditOf('table.finished', [table.id])).toHaveLength(1);

    // Another table under the same key is another request: refused.
    const otherTable = await createTable(await setupAgent(t), venue.venueId);
    const reused = await finish(waiter, otherTable, key);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

    const nothing = await finish(waiter, table);
    expect(nothing.status).toBe(200);
    expect(nothing.body).toMatchObject({ delivered: [], stillWaiting: 0, sessionsEnded: 0 });
  });

  it('an older order in preparation is delivered through READY, as the state machine has it', async () => {
    // The fixture's own table and guest session (made directly in the database).
    const table = { id: venue.tableId };
    const { orderId } = await insertOrder(t.db.owner, venue);
    expect(await transitionOrder(t.db.owner, orderId, 'PENDING', 'CONFIRMED', 0)).toBe(1);
    expect(await transitionOrder(t.db.owner, orderId, 'CONFIRMED', 'IN_PREPARATION', 1)).toBe(1);
    const done = await finish(waiter, table);
    expect(done.status).toBe(200);
    expect(await statusOf(orderId)).toBe('DELIVERED');
    const steps = await t.db.owner.query<{ from_status: string; to_status: string }>(
      `SELECT from_status, to_status FROM order_status_history
        WHERE order_id = $1 AND actor_type = 'STAFF' ORDER BY created_at, id`,
      [orderId],
    );
    expect(steps.rows).toEqual([
      { from_status: 'IN_PREPARATION', to_status: 'READY' },
      { from_status: 'READY', to_status: 'DELIVERED' },
    ]);
  });

  it('needs an Idempotency-Key; the platform may not; another venue is 404', async () => {
    const table = await createTable(await setupAgent(t), venue.venueId);
    const guest = await seatGuest(t, venue.venueId, table);
    const a = await order(guest);
    await accept(a);

    const missing = await finish(waiter, table, null);
    expect(missing.status).toBe(422);
    expect(missing.body.error.details.issues).toEqual([
      { path: 'headers.idempotency-key', message: 'required' },
    ]);
    const platform = await signIn(t, venue.platform.email);
    expect((await finish(platform, table)).status).toBe(404);
    const otherWaiter = await signIn(t, other.waiter.email);
    expect((await finish(otherWaiter, table)).status).toBe(404);
    expect((await finish(otherWaiter, table, uuidv7(), other.venueId)).status).toBe(404);
    expect((await finish(waiter, { id: uuidv7() })).status).toBe(404);
    // Nothing happened.
    expect(await statusOf(a)).toBe('CONFIRMED');
    expect((await guest.agent.get(`${API}/guest/session`)).status).toBe(200);
  });

  it('A-214, 3: only the orders the waiter saw; one accepted or sent during the 5 s stays, with its guest', async () => {
    const table = await createTable(await setupAgent(t), venue.venueId);
    const seenGuest = await seatGuest(t, venue.venueId, table);
    const lateAccepted = await seatGuest(t, venue.venueId, table);
    const lateSent = await seatGuest(t, venue.venueId, table);
    const seen = await order(seenGuest);
    await accept(seen);
    t.clock.advanceMinutes(1);
    // The waiter presses "Dovršeno" now; during the 5 s to undo it:
    const accepted = await order(lateAccepted);
    await accept(accepted);
    const sent = await order(lateSent);

    const done = await finish(waiter, table).send({ orderIds: [seen], heldMs: 5000 });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ stillWaiting: 1, stillAccepted: 1, sessionsEnded: 1 });
    expect((done.body.delivered as { id: string }[]).map((o) => o.id)).toEqual([seen]);
    expect(await statusOf(seen)).toBe('DELIVERED');
    expect(await statusOf(accepted)).toBe('CONFIRMED');
    expect(await statusOf(sent)).toBe('PENDING');
    // Only the guest whose order was delivered is signed out.
    expect((await seenGuest.agent.get(`${API}/guest/session`)).status).toBe(401);
    expect((await lateAccepted.agent.get(`${API}/guest/session`)).status).toBe(200);
    expect((await lateSent.agent.get(`${API}/guest/session`)).status).toBe(200);
    expect(await auditOf('table.finished', [table.id])).toMatchObject([
      { after: { delivered: [seen], still_waiting: 1, still_accepted: 1, sessions_ended: 1 } },
    ]);
  });

  it('A-214, 3: a guest who sat down during the 5 s keeps the session; one from before does not', async () => {
    const table = await createTable(await setupAgent(t), venue.venueId);
    const before = await seatGuest(t, venue.venueId, table);
    t.clock.advanceMinutes(1);
    const during = await seatGuest(t, venue.venueId, table);
    t.clock.advanceMinutes(0.05);
    const done = await finish(waiter, table).send({ orderIds: [], heldMs: 5000 });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({ delivered: [], sessionsEnded: 1 });
    expect((await before.agent.get(`${API}/guest/session`)).status).toBe(401);
    expect((await during.agent.get(`${API}/guest/session`)).status).toBe(200);
  });

  it('A-214, 3: the body is checked; the same key with other orders is another request', async () => {
    const table = await createTable(await setupAgent(t), venue.venueId);
    const guest = await seatGuest(t, venue.venueId, table);
    const a = await order(guest);
    await accept(a);
    for (const body of [
      { orderIds: ['not-a-uuid'] },
      { orderIds: a },
      { heldMs: -1 },
      { heldMs: 10 * 60_000 + 1 },
      { heldMs: 1.5 },
      { orderIds: [a], extra: true },
    ]) {
      const refused = await finish(waiter, table).send(body);
      expect(refused.status, JSON.stringify(body)).toBe(422);
      expect(refused.body.error.code).toBe('VALIDATION_FAILED');
    }
    expect(await statusOf(a)).toBe('CONFIRMED');

    const key = uuidv7();
    const first = await finish(waiter, table, key).send({ orderIds: [a], heldMs: 5000 });
    expect(first.status).toBe(200);
    // A retry after a lost answer sends the same: the same answer, done once.
    const again = await finish(waiter, table, key).send({ orderIds: [a], heldMs: 5200 });
    expect(again.status).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    const other = await finish(waiter, table, key).send({ orderIds: [], heldMs: 5000 });
    expect(other.status).toBe(422);
    expect(other.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('one order cannot be delivered on its own: the transition route still only accepts or cancels', async () => {
    const table = await createTable(await setupAgent(t), venue.venueId);
    const guest = await seatGuest(t, venue.venueId, table);
    const a = await order(guest);
    await accept(a);
    const refused = await waiter
      .post(`${API}/venues/${venue.venueId}/orders/${a}/transitions`)
      .set(browser)
      .set('If-Match', '"1"')
      .send({ to: 'DELIVERED' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('INVALID_TRANSITION');
  });
});
