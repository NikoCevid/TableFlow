import { transitionOrder } from '@tableflow/database/testing';
import { uuidv7 } from '@tableflow/shared';
import { CANCEL_REASON_CODES } from '@tableflow/types';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  type SeatedGuest,
  type TestApp,
  type VenueWithUsers,
  addMember,
  browser,
  createTestApp,
  createUser,
  createVenue,
  placeOrder,
  seatGuest,
  signIn,
  waitForBlockedStatement,
} from './support/harness.ts';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({
    database: 'orders',
    env: { GUEST_OPEN_ORDERS_PER_SESSION_MAX: '50', GUEST_OPEN_ORDERS_PER_TABLE_MAX: '500' },
  });
});

afterAll(async () => {
  await t.close();
});

interface Scene {
  readonly venue: VenueWithUsers;
  readonly owner: supertest.Agent;
  readonly waiter: supertest.Agent;
  readonly secondWaiter: supertest.Agent;
  /** The platform administrator: never sees orders (A-188). */
  readonly platform: supertest.Agent;
  readonly guest: SeatedGuest;
  /** Places an order (a cappuccino, 320) and returns its id. */
  order(quantity?: number, guest?: SeatedGuest): Promise<string>;
  path(orderId: string): string;
  move(
    agent: supertest.Agent,
    orderId: string,
    body: Record<string, unknown>,
    ifMatch?: string,
  ): Promise<supertest.Response>;
}

let counter = 0;
async function scene(): Promise<Scene> {
  counter += 1;
  const venue = await createVenue(t, `Orders${String(counter)}`);
  const owner = await signIn(t, venue.owner.email);
  const s: Scene = {
    venue,
    owner,
    waiter: await signIn(t, venue.waiter.email),
    secondWaiter: await signIn(t, venue.secondWaiter.email),
    platform: await signIn(t, venue.platform.email),
    guest: await seatGuest(t, venue.venueId),
    async order(quantity = 1, guest = s.guest) {
      const response = await placeOrder(guest.agent, {
        items: [{ productId: venue.secondProductId, quantity }],
        expectedTotal: 320 * quantity,
      });
      expect(response.status).toBe(201);
      return response.body.id as string;
    },
    path: (orderId) => `${API}/venues/${venue.venueId}/orders/${orderId}`,
    async move(agent, orderId, body, ifMatch) {
      const etag = ifMatch ?? (await agent.get(s.path(orderId))).headers.etag ?? '"0"';
      return agent
        .post(`${s.path(orderId)}/transitions`)
        .set(browser)
        .set('If-Match', etag)
        .send(body);
    },
  };
  return s;
}

const sql = <R extends object>(text: string, params: unknown[] = []) =>
  t.db.owner.query<R>(text, params).then((result) => result.rows);

const historyOf = (orderId: string) =>
  sql<{
    from_status: string | null;
    to_status: string;
    actor_type: string;
    actor_user_id: string | null;
    reason: string | null;
  }>(
    `SELECT from_status, to_status, actor_type, actor_user_id, reason FROM order_status_history
      WHERE order_id = $1 ORDER BY created_at, id`,
    [orderId],
  );

const eventsOf = (orderId: string) =>
  sql<{ type: string; seq: string; payload: { version: number; status: string } }>(
    'SELECT type, seq, payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY seq',
    [orderId],
  );

describe('reading orders', () => {
  it("every role sees the venue's orders with their lines, newest first, and what it may do next", async () => {
    const s = await scene();
    const first = await s.order();
    const second = await s.order(2);
    const expected: Record<string, string[]> = {
      owner: ['CONFIRMED', 'CANCELLED'],
      waiter: ['CONFIRMED', 'CANCELLED'],
      secondWaiter: ['CONFIRMED', 'CANCELLED'],
    };
    expect((await s.platform.get(`${API}/venues/${s.venue.venueId}/orders`)).status).toBe(404);
    for (const [role, agent] of Object.entries({
      owner: s.owner,
      waiter: s.waiter,
      secondWaiter: s.secondWaiter,
    })) {
      const list = await agent.get(`${API}/venues/${s.venue.venueId}/orders`);
      expect(list.status).toBe(200);
      const items = list.body.items as { id: string; allowedTransitions: string[] }[];
      expect(items.map((o) => o.id)).toEqual([second, first]);
      expect(items[0]?.allowedTransitions, role).toEqual(expected[role]);
    }
    const one = (await s.waiter.get(`${API}/venues/${s.venue.venueId}/orders`)).body.items[0];
    expect(one).toMatchObject({
      number: 2,
      status: 'PENDING',
      version: 0,
      table: { id: s.guest.table.id, number: s.guest.table.number },
      totalGross: 640,
      currency: 'EUR',
      acknowledgedAt: null,
      acknowledgedBy: null,
      cancelReason: null,
      items: [
        {
          productId: s.venue.secondProductId,
          productName: 'Cappuccino',
          quantity: 2,
          lineTotalGross: 640,
          modifiers: [],
        },
      ],
    });
    expect(one.history).toBeUndefined();
  });

  it('one order with its history and its version as ETag', async () => {
    const s = await scene();
    const id = await s.order();
    const response = await s.secondWaiter.get(s.path(id));
    expect(response.status).toBe(200);
    expect(response.headers.etag).toBe('"0"');
    expect(response.body.history).toEqual([
      {
        fromStatus: null,
        toStatus: 'PENDING',
        actorType: 'GUEST',
        actor: null,
        reason: null,
        reasonCode: null,
        createdAt: expect.any(String) as unknown,
      },
    ]);
  });

  it('filters by status, by "active", by business day and by table, and pages by cursor', async () => {
    const s = await scene();
    const other = await seatGuest(t, s.venue.venueId);
    const a = await s.order();
    const b = await s.order();
    const c = await s.order(1, other);
    expect((await s.move(s.waiter, a, { to: 'CONFIRMED' })).status).toBe(200);
    expect((await s.move(s.waiter, b, { to: 'CANCELLED', reasonCode: 'ASK_STAFF' })).status).toBe(
      200,
    );
    const list = async (query: string) =>
      (
        (await s.waiter.get(`${API}/venues/${s.venue.venueId}/orders?${query}`)).body as {
          items: { id: string }[];
        }
      ).items.map((o) => o.id);
    expect(await list('status=PENDING')).toEqual([c]);
    expect(await list('status=PENDING,CONFIRMED')).toEqual([c, a]);
    expect(await list('active=true')).toEqual([c, a]);
    expect(await list('active=false')).toEqual([b]);
    expect(await list(`tableId=${other.table.id}`)).toEqual([c]);
    const [day] = await sql<{ d: string }>(
      'SELECT business_date::text AS d FROM orders WHERE id = $1',
      [a],
    );
    expect(await list(`businessDate=${day?.d ?? ''}`)).toEqual([c, b, a]);
    expect(await list('businessDate=2001-01-01')).toEqual([]);

    const page1 = await s.waiter.get(`${API}/venues/${s.venue.venueId}/orders?limit=2`);
    expect((page1.body.items as { id: string }[]).map((o) => o.id)).toEqual([c, b]);
    const page2 = await s.waiter.get(
      `${API}/venues/${s.venue.venueId}/orders?limit=2&cursor=${page1.body.nextCursor as string}`,
    );
    expect((page2.body.items as { id: string }[]).map((o) => o.id)).toEqual([a]);
    expect(page2.body.nextCursor).toBeNull();
    for (const bad of [
      'status=PAID',
      'active=1',
      'businessDate=2026-13-01',
      'limit=500',
      'tableId=x',
      'venueId=x',
    ]) {
      expect((await s.waiter.get(`${API}/venues/${s.venue.venueId}/orders?${bad}`)).status).toBe(
        422,
      );
    }
  });

  it('the board: everything nobody has dealt with, and every accepted order until "Dovršeno" (A-212 C)', async () => {
    const s = await scene();
    const board = async (query = '') => {
      const response = await s.waiter.get(
        `${API}/venues/${s.venue.venueId}/orders?board=true${query}`,
      );
      expect(response.status).toBe(200);
      return response.body as { items: { id: string }[]; nextCursor: string | null };
    };
    const ids = async () => (await board()).items.map((o) => o.id);

    const accepted = await s.order();
    const cancelled = await s.order();
    const waiting = await s.order();
    await s.move(s.waiter, accepted, { to: 'CONFIRMED' });
    await s.move(s.waiter, cancelled, { to: 'CANCELLED', reasonCode: 'ASK_STAFF' });
    expect(await ids()).toEqual([waiting, accepted]);

    // Pages by cursor like every other list, without repeats.
    const first = await board('&limit=1');
    expect(first.items.map((o) => o.id)).toEqual([waiting]);
    expect(first.nextCursor).toBe(waiting);
    const second = await board(`&limit=1&cursor=${first.nextCursor ?? ''}`);
    expect(second.items.map((o) => o.id)).toEqual([accepted]);
    expect(second.nextCursor).toBeNull();

    // No time limit any more: hours later the accepted order is still there,
    // as is one the venue accepted by itself (seen or not).
    const unseen = await s.order();
    expect(await transitionOrder(t.db.owner, unseen, 'PENDING', 'CONFIRMED', 0)).toBe(1);
    t.clock.advanceMinutes(240);
    expect(await ids()).toEqual([unseen, waiting, accepted]);
    await s.waiter
      .post(`${s.path(unseen)}/acknowledge`)
      .set(browser)
      .set('If-Match', '"1"');
    t.clock.advanceMinutes(240);
    expect(await ids()).toEqual([unseen, waiting, accepted]);
    // Delivered ("Dovršeno"): it leaves the board, and stays in the normal list.
    expect(await transitionOrder(t.db.owner, accepted, 'CONFIRMED', 'DELIVERED', 1)).toBe(1);
    expect(await ids()).toEqual([unseen, waiting]);
    const all = await s.waiter.get(`${API}/venues/${s.venue.venueId}/orders`);
    expect((all.body.items as { id: string }[]).map((o) => o.id)).toContain(accepted);

    for (const other of ['active=true', 'status=PENDING', 'businessDate=2026-01-01']) {
      const refused = await s.waiter.get(
        `${API}/venues/${s.venue.venueId}/orders?board=true&${other}`,
      );
      expect(refused.status, other).toBe(422);
    }
    expect((await s.waiter.get(`${API}/venues/${s.venue.venueId}/orders?board=false`)).status).toBe(
      422,
    );

    const elsewhere = await scene();
    const theirs = await elsewhere.waiter.get(
      `${API}/venues/${elsewhere.venue.venueId}/orders?board=true`,
    );
    expect(theirs.body.items).toEqual([]);
  });

  it("another venue's orders do not exist here", async () => {
    const s = await scene();
    const other = await scene();
    const theirs = await other.order();
    expect((await s.owner.get(`${API}/venues/${s.venue.venueId}/orders/${theirs}`)).status).toBe(
      404,
    );
    expect(
      (
        await s.owner
          .post(`${API}/venues/${s.venue.venueId}/orders/${theirs}/transitions`)
          .set(browser)
          .set('If-Match', '"0"')
          .send({ to: 'CONFIRMED' })
      ).status,
    ).toBe(404);
    expect(
      (
        await s.owner
          .post(`${API}/venues/${s.venue.venueId}/orders/${theirs}/acknowledge`)
          .set(browser)
          .set('If-Match', '"0"')
      ).status,
    ).toBe(404);
    expect((await s.owner.get(`${API}/venues/${s.venue.venueId}/orders`)).body.items).toEqual([]);
    const [row] = await sql<{ status: string; version: number }>(
      'SELECT status, version FROM orders WHERE id = $1',
      [theirs],
    );
    expect(row).toEqual({ status: 'PENDING', version: 0 });
  });
});

describe('moving an order along', () => {
  it('PENDING -> CONFIRMED: history, event and version follow, and accepted is the last step', async () => {
    const s = await scene();
    const id = await s.order();
    const response = await s.move(s.waiter, id, { to: 'CONFIRMED' }, '"0"');
    expect(response.status).toBe(200);
    expect(response.headers.etag).toBe('"1"');
    expect(response.body).toMatchObject({
      changed: true,
      order: { status: 'CONFIRMED', version: 1 },
    });
    const final = await s.waiter.get(s.path(id));
    expect(final.body).toMatchObject({ status: 'CONFIRMED', allowedTransitions: ['CANCELLED'] });
    // The first staff action also recorded that the order was seen.
    expect(final.body.acknowledgedBy).toEqual({
      id: s.venue.waiter.id,
      name: expect.any(String) as unknown,
    });
    expect(final.body.acknowledgedAt).not.toBeNull();

    // The steps the state machine still knows are not part of the flow, for anyone.
    for (const [agent, to] of [
      [s.secondWaiter, 'IN_PREPARATION'],
      [s.owner, 'IN_PREPARATION'],
      [s.waiter, 'DELIVERED'],
    ] as const) {
      const refused = await s.move(agent, id, { to }, '"1"');
      expect(refused.status, to).toBe(409);
      expect(refused.body.error.code).toBe('INVALID_TRANSITION');
    }

    expect(
      (await historyOf(id)).map((h) => [h.from_status, h.to_status, h.actor_type, h.actor_user_id]),
    ).toEqual([
      [null, 'PENDING', 'GUEST', null],
      ['PENDING', 'CONFIRMED', 'STAFF', s.venue.waiter.id],
    ]);
    const events = await eventsOf(id);
    expect(events.map((e) => [e.type, e.payload.version, e.payload.status])).toEqual([
      ['order.created', 0, 'PENDING'],
      ['order.confirmed', 1, 'CONFIRMED'],
    ]);
    const seqs = events.map((e) => Number(e.seq));
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
  });

  it("an older order further along can only be cancelled, and it stays the owner's decision", async () => {
    const s = await scene();
    const id = await s.order();
    await s.move(s.waiter, id, { to: 'CONFIRMED' }, '"0"');
    expect(await transitionOrder(t.db.owner, id, 'CONFIRMED', 'IN_PREPARATION', 1)).toBe(1);
    expect((await s.owner.get(s.path(id))).body.allowedTransitions).toEqual(['CANCELLED']);
    expect((await s.waiter.get(s.path(id))).body.allowedTransitions).toEqual([]);
    expect((await s.move(s.secondWaiter, id, { to: 'READY' }, '"2"')).status).toBe(409);
    expect(
      (
        await s.move(s.waiter, id, {
          to: 'CANCELLED',
          reasonCode: 'ASK_STAFF',
          reason: 'Gost otišao',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await s.move(s.owner, id, {
          to: 'CANCELLED',
          reasonCode: 'ASK_STAFF',
          reason: 'Gost otišao',
        })
      ).status,
    ).toBe(200);
  });

  it('needs If-Match; a stale version is refused; the target state already reached is a no-op', async () => {
    const s = await scene();
    const id = await s.order();
    const without = await s.waiter
      .post(`${s.path(id)}/transitions`)
      .set(browser)
      .send({ to: 'CONFIRMED' });
    expect(without.status).toBe(422);
    expect((await s.move(s.waiter, id, { to: 'CONFIRMED' }, '"0"')).body.changed).toBe(true);

    // A second click with the old version: already there, nothing happens.
    const again = await s.move(s.waiter, id, { to: 'CONFIRMED' }, '"0"');
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      changed: false,
      order: { status: 'CONFIRMED', version: 1 },
    });
    // Another change with the old version: refused.
    const stale = await s.move(
      s.waiter,
      id,
      { to: 'CANCELLED', reasonCode: 'ASK_STAFF', reason: 'Gost otišao' },
      '"0"',
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { current_version: 1 },
    });
    expect(await historyOf(id)).toHaveLength(2);
  });

  it('a transition the state machine does not have: 409 INVALID_TRANSITION with what is allowed', async () => {
    const s = await scene();
    const id = await s.order();
    const skip = await s.move(s.owner, id, { to: 'READY' });
    expect(skip.status).toBe(409);
    expect(skip.body.error).toMatchObject({
      code: 'INVALID_TRANSITION',
      details: { from: 'PENDING', to: 'READY', allowed: ['CONFIRMED', 'CANCELLED'] },
    });
    await s.move(s.owner, id, { to: 'CANCELLED', reasonCode: 'ASK_STAFF' });
    const afterEnd = await s.move(s.owner, id, { to: 'CONFIRMED' });
    expect(afterEnd.status).toBe(409);
    expect(afterEnd.body.error.code).toBe('INVALID_TRANSITION');
    for (const to of ['PENDING', 'PAID', 'confirmed']) {
      expect((await s.move(s.owner, id, { to })).status).toBe(422);
    }
  });

  it('what each role may do', async () => {
    const s = await scene();
    const id = await s.order();
    // The platform does not see orders, let alone move them (A-188).
    const byPlatform = await s.platform
      .post(`${s.path(id)}/transitions`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CONFIRMED' });
    expect(byPlatform.status).toBe(404);
    await s.move(s.waiter, id, { to: 'CONFIRMED' });
    // Cancelling an accepted order takes a reason.
    const noReason = await s.move(s.waiter, id, { to: 'CANCELLED', reasonCode: 'ASK_STAFF' });
    expect(noReason.status).toBe(422);
    expect(noReason.body.error.details).toEqual({
      issues: [{ path: 'reason', message: 'required' }],
    });
    const cancelled = await s.move(s.waiter, id, {
      to: 'CANCELLED',
      reasonCode: 'SOLD_OUT',
      reason: '  Nestalo mlijeka ',
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.order).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'Nestalo mlijeka',
    });
    const audit = await sql<{
      action: string;
      actor_user_id: string;
      before: unknown;
      after: unknown;
    }>(
      `SELECT action, actor_user_id, before, after FROM audit_logs WHERE entity_id = $1 AND action <> 'order.created'`,
      [id],
    );
    expect(audit).toEqual([
      {
        action: 'order.cancelled',
        actor_user_id: s.venue.waiter.id,
        before: { status: 'CONFIRMED' },
        after: {
          status: 'CANCELLED',
          reason: 'Nestalo mlijeka',
          reason_code: 'SOLD_OUT',
          subject: { order: expect.any(Number) as unknown, table: expect.any(Object) as unknown },
        },
      },
    ]);
  });

  it('rejecting an order nobody accepted yet needs no reason; a reason only goes with a cancellation', async () => {
    const s = await scene();
    const id = await s.order();
    const withReason = await s.move(s.waiter, id, { to: 'CONFIRMED', reason: 'Zašto ne' });
    expect(withReason.status).toBe(422);
    expect(withReason.body.error.details).toEqual({
      issues: [{ path: 'reason', message: 'only_when_cancelling' }],
    });
    const rejected = await s.move(s.waiter, id, { to: 'CANCELLED', reasonCode: 'ASK_STAFF' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.order).toMatchObject({ status: 'CANCELLED', cancelReason: null });
  });

  it('four people confirming at once: exactly one change, one history entry, one event', async () => {
    const s = await scene();
    const id = await s.order();
    const responses = await Promise.all(
      [s.owner, s.secondWaiter, s.waiter, s.owner].map((agent) =>
        s.move(agent, id, { to: 'CONFIRMED' }, '"0"'),
      ),
    );
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(responses.filter((r) => r.body.changed === true)).toHaveLength(1);
    expect((await historyOf(id)).filter((h) => h.to_status === 'CONFIRMED')).toHaveLength(1);
    expect((await eventsOf(id)).filter((e) => e.type === 'order.confirmed')).toHaveLength(1);
    const [row] = await sql<{ version: number }>('SELECT version FROM orders WHERE id = $1', [id]);
    expect(row?.version).toBe(1);
  });

  it('confirming and cancelling at once: one wins, the other is told the order changed', async () => {
    const s = await scene();
    for (let round = 0; round < 5; round += 1) {
      const id = await s.order();
      const [confirm, cancel] = await Promise.all([
        s.move(s.waiter, id, { to: 'CONFIRMED' }, '"0"'),
        s.move(s.owner, id, { to: 'CANCELLED', reasonCode: 'ASK_STAFF' }, '"0"'),
      ]);
      const outcomes = [confirm.status, cancel.status].sort();
      expect(outcomes).toEqual([200, 409]);
      const loser = confirm.status === 409 ? confirm : cancel;
      expect(loser.body.error.code).toBe('VERSION_CONFLICT');
      expect(await historyOf(id)).toHaveLength(2);
    }
  });

  it('a change committed between reading the order and writing it, same status: VERSION_CONFLICT', async () => {
    const s = await scene();
    const id = await s.order();
    expect((await s.move(s.waiter, id, { to: 'CONFIRMED' }, '"0"')).status).toBe(200);
    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      // Another change of the same order (as an acknowledgement would be), not yet committed.
      await blocker.query(
        'UPDATE orders SET version = version + 1, guest_note = guest_note WHERE id = $1',
        [id],
      );
      const pending = s
        .move(
          s.waiter,
          id,
          { to: 'CANCELLED', reasonCode: 'ASK_STAFF', reason: 'Gost otišao' },
          '"1"',
        )
        .then((r) => r);
      await waitForBlockedStatement(t);
      await blocker.query('COMMIT');
      const response = await pending;
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('VERSION_CONFLICT');
    } finally {
      blocker.release();
    }
    const [row] = await sql<{ status: string; version: number }>(
      'SELECT status, version FROM orders WHERE id = $1',
      [id],
    );
    expect(row).toEqual({ status: 'CONFIRMED', version: 2 });
    expect((await eventsOf(id)).map((e) => e.type)).toEqual(['order.created', 'order.confirmed']);
  });

  it('an owner demoted in the middle of a cancellation does not get it through', async () => {
    const s = await scene();
    const id = await s.order();
    await s.move(s.waiter, id, { to: 'CONFIRMED' });
    // A second owner, so the first may become a waiter (the last owner stays).
    const extra = await createUser(t, `second-owner-${s.venue.venueId}@example.test`);
    await addMember(t, s.venue.venueId, extra.id, 'OWNER');
    // An older order in preparation: cancelling it stays the owner's decision.
    expect(await transitionOrder(t.db.owner, id, 'CONFIRMED', 'IN_PREPARATION', 1)).toBe(1);
    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM venues WHERE id = $1 FOR UPDATE', [s.venue.venueId]);
      const pending = s
        .move(
          s.owner,
          id,
          { to: 'CANCELLED', reasonCode: 'ASK_STAFF', reason: 'Gost otišao' },
          '"2"',
        )
        .then((r) => r);
      await waitForBlockedStatement(t);
      await blocker.query(`UPDATE venue_members SET roles = '{WAITER}' WHERE id = $1`, [
        s.venue.ownerMemberId,
      ]);
      await blocker.query('COMMIT');
      const response = await pending;
      expect(response.status).toBe(403);
      expect(response.body.error.details).toEqual({ reason: 'transition_not_allowed_for_role' });
    } finally {
      blocker.release();
    }
    const [row] = await sql<{ status: string }>('SELECT status FROM orders WHERE id = $1', [id]);
    expect(row?.status).toBe('IN_PREPARATION');
  });

  it('a member removed in the middle of a change does not get it through', async () => {
    const s = await scene();
    const id = await s.order();
    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM venues WHERE id = $1 FOR UPDATE', [s.venue.venueId]);
      const pending = s.move(s.waiter, id, { to: 'CONFIRMED' }, '"0"').then((r) => r);
      await waitForBlockedStatement(t);
      await blocker.query(`UPDATE venue_members SET status = 'DISABLED' WHERE id = $1`, [
        s.venue.waiterMemberId,
      ]);
      await blocker.query('COMMIT');
      const response = await pending;
      expect(response.status).toBe(403);
      expect(response.body.error.details).toEqual({ reason: 'membership_changed' });
    } finally {
      blocker.release();
    }
  });
});

describe('the reason a guest is told (A-201)', () => {
  it.each(CANCEL_REASON_CODES)(
    '%s is stored with the cancellation, its history and its audit entry',
    async (reasonCode) => {
      const s = await scene();
      const id = await s.order();
      await s.move(s.waiter, id, { to: 'CONFIRMED' });
      const cancelled = await s.move(s.waiter, id, {
        to: 'CANCELLED',
        reasonCode,
        reason: 'Interna napomena',
      });
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.order).toMatchObject({
        status: 'CANCELLED',
        cancelReason: 'Interna napomena',
        cancelReasonCode: reasonCode,
      });
      const detail = await s.waiter.get(s.path(id));
      expect(detail.body.history.at(-1)).toMatchObject({
        toStatus: 'CANCELLED',
        reason: 'Interna napomena',
        reasonCode,
      });
      const history = await sql<{ reason_code: string | null }>(
        `SELECT reason_code FROM order_status_history WHERE order_id = $1 AND to_status = 'CANCELLED'`,
        [id],
      );
      expect(history).toEqual([{ reason_code: reasonCode }]);
      const audit = await sql<{ after: unknown }>(
        `SELECT after FROM audit_logs WHERE entity_id = $1 AND action = 'order.cancelled'`,
        [id],
      );
      expect(audit).toEqual([
        {
          after: {
            status: 'CANCELLED',
            reason: 'Interna napomena',
            reason_code: reasonCode,
            subject: { order: expect.any(Number) as unknown, table: expect.any(Object) as unknown },
          },
        },
      ]);
    },
  );

  it('rejecting with a code needs no text, except with OTHER', async () => {
    const s = await scene();
    const soldOut = await s.order();
    const rejected = await s.move(s.waiter, soldOut, { to: 'CANCELLED', reasonCode: 'SOLD_OUT' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.order).toMatchObject({ cancelReasonCode: 'SOLD_OUT', cancelReason: null });

    const other = await s.order();
    const bare = await s.move(s.waiter, other, { to: 'CANCELLED', reasonCode: 'OTHER' });
    expect(bare.status).toBe(422);
    expect(bare.body.error.code).toBe('VALIDATION_FAILED');
    expect(bare.body.error.details).toEqual({ issues: [{ path: 'reason', message: 'required' }] });
    const withText = await s.move(s.waiter, other, {
      to: 'CANCELLED',
      reasonCode: 'OTHER',
      reason: 'Gost je otišao',
    });
    expect(withText.status).toBe(200);
  });

  it('"cancelledFrom" tells a rejection from a cancellation: in the list, the detail and the answer', async () => {
    const s = await scene();
    const open = await s.order();
    const rejected = await s.order();
    const cancelled = await s.order();
    await s.move(s.waiter, open, { to: 'CONFIRMED' });
    const rejection = await s.move(s.waiter, rejected, { to: 'CANCELLED', reasonCode: 'SOLD_OUT' });
    expect(rejection.body.order.cancelledFrom).toBe('PENDING');
    await s.move(s.waiter, cancelled, { to: 'CONFIRMED' });
    const cancellation = await s.move(s.waiter, cancelled, {
      to: 'CANCELLED',
      reasonCode: 'ASK_STAFF',
      reason: 'Gost je otišao',
    });
    expect(cancellation.body.order.cancelledFrom).toBe('CONFIRMED');

    const expected = { [open]: null, [rejected]: 'PENDING', [cancelled]: 'CONFIRMED' };
    const list = await s.waiter.get(`${API}/venues/${s.venue.venueId}/orders`);
    expect(list.status).toBe(200);
    const listed = Object.fromEntries(
      (list.body.items as { id: string; cancelledFrom: string | null }[])
        .filter((item) => item.id in expected)
        .map((item) => [item.id, item.cancelledFrom]),
    );
    expect(listed).toEqual(expected);
    // The detail reads the whole history: still the transition into CANCELLED,
    // never its first entry (the order's creation, from nothing).
    for (const [id, from] of Object.entries(expected)) {
      const detail = await s.waiter.get(s.path(id));
      expect(detail.body.history.length).toBeGreaterThan(1);
      expect(detail.body.cancelledFrom).toBe(from);
    }
    // The guest is not told how the venue's work went.
    const guest = await s.guest.agent.get(`${API}/guest/orders/${rejected}`).set(browser);
    expect(guest.status).toBe(200);
    expect(guest.body).not.toHaveProperty('cancelledFrom');
  });

  it('cancelling an accepted order still needs the text, whatever the code (A-04)', async () => {
    const s = await scene();
    const id = await s.order();
    await s.move(s.waiter, id, { to: 'CONFIRMED' });
    for (const reasonCode of ['SOLD_OUT', 'OTHER']) {
      const response = await s.move(s.waiter, id, { to: 'CANCELLED', reasonCode });
      expect(response.status).toBe(422);
      expect(response.body.error.details).toEqual({
        issues: [{ path: 'reason', message: 'required' }],
      });
    }
  });

  it('a code only goes with a cancellation, and only a known one', async () => {
    const s = await scene();
    const id = await s.order();
    const confirm = await s.move(s.waiter, id, { to: 'CONFIRMED', reasonCode: 'SOLD_OUT' });
    expect(confirm.status).toBe(422);
    expect(confirm.body.error.details).toEqual({
      issues: [{ path: 'reasonCode', message: 'only_when_cancelling' }],
    });
    const unknown = await s.move(s.waiter, id, { to: 'CANCELLED', reasonCode: 'KITCHEN_CLOSED' });
    expect(unknown.status).toBe(422);
    expect(unknown.body.error.code).toBe('VALIDATION_FAILED');
    // CONTRACT: a cancellation without a code is refused, with or without the staff's text.
    for (const body of [{ to: 'CANCELLED' }, { to: 'CANCELLED', reason: 'Gost je otišao' }]) {
      const none = await s.move(s.waiter, id, body);
      expect(none.status).toBe(422);
      expect(none.body.error.details).toEqual({
        issues: [{ path: 'reasonCode', message: 'required' }],
      });
    }
    expect((await s.waiter.get(s.path(id))).body.status).toBe('PENDING');
  });

  it("the staff's own text never reaches the guest: no response, no replay, no event payload", async () => {
    const s = await scene();
    const marker = `INTERNO-${uuidv7()}`;
    const key = uuidv7();
    const body = {
      items: [{ productId: s.venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    };
    const placed = await placeOrder(s.guest.agent, body, key);
    expect(placed.status).toBe(201);
    const id = placed.body.id as string;
    await s.move(s.waiter, id, { to: 'CONFIRMED' });
    const cancelled = await s.move(s.waiter, id, {
      to: 'CANCELLED',
      reasonCode: 'OTHER',
      reason: marker,
    });
    expect(cancelled.status).toBe(200);
    expect(JSON.stringify(cancelled.body)).toContain(marker); // staff do see it

    const guestResponses = [
      await s.guest.agent.get(`${API}/guest/orders`).set(browser),
      await s.guest.agent.get(`${API}/guest/orders/${id}`).set(browser),
      await placeOrder(s.guest.agent, body, key), // the stored answer, replayed
    ];
    for (const response of guestResponses) {
      expect(response.status).toBeLessThan(300);
      expect(JSON.stringify(response.body)).not.toContain(marker);
      expect(JSON.stringify(response.headers)).not.toContain(marker);
    }
    const detail = guestResponses[1]?.body as Record<string, unknown>;
    expect(detail).toMatchObject({ status: 'CANCELLED', cancelReasonCode: 'OTHER' });
    expect(detail).not.toHaveProperty('cancelReason');
    const listed = guestResponses[0]?.body as { id: string }[];
    expect(listed.find((order) => order.id === id)).toMatchObject({ cancelReasonCode: 'OTHER' });

    // What the realtime relay publishes is the outbox payload: minimal, without the text.
    const events = await eventsOf(id);
    expect(events.map((event) => event.type)).toContain('order.cancelled');
    expect(JSON.stringify(events)).not.toContain(marker);
    for (const event of events) {
      expect(Object.keys(event.payload).sort()).toEqual(['guestSessionId', 'status', 'version']);
    }
  });
});

describe('acknowledging', () => {
  const auto = (s: Scene) =>
    sql(`UPDATE venues SET acceptance_mode = 'AUTO' WHERE id = $1`, [s.venue.venueId]);

  it('an order the venue accepted by itself (AUTO) is marked as seen, once, with an event', async () => {
    const s = await scene();
    await auto(s);
    const id = await s.order();
    const path = `${s.path(id)}/acknowledge`;
    expect((await s.waiter.post(path).set(browser)).status).toBe(422);
    const seen = await s.waiter.post(path).set(browser).set('If-Match', '"1"');
    expect(seen.status).toBe(200);
    expect(seen.headers.etag).toBe('"2"');
    expect(seen.body).toMatchObject({
      changed: true,
      order: { status: 'CONFIRMED', version: 2, acknowledgedBy: { id: s.venue.waiter.id } },
    });
    const again = await s.owner.post(path).set(browser).set('If-Match', '"1"');
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      changed: false,
      order: { version: 2, acknowledgedBy: { id: s.venue.waiter.id } },
    });
    const events = await eventsOf(id);
    expect(events.map((e) => e.type)).toEqual([
      'order.created',
      'order.confirmed',
      'order.acknowledged',
    ]);
    expect(events[2]?.payload).toMatchObject({ version: 2, status: 'CONFIRMED' });
    // Nothing in the history: seeing an order is not a change of its status.
    expect((await historyOf(id)).map((h) => h.to_status)).toEqual(['PENDING', 'CONFIRMED']);
    // A later transition keeps the first acknowledgement.
    expect(
      (
        await s.move(
          s.owner,
          id,
          { to: 'CANCELLED', reasonCode: 'ASK_STAFF', reason: 'Gost otišao' },
          '"2"',
        )
      ).status,
    ).toBe(200);
    expect((await s.owner.get(s.path(id))).body.acknowledgedBy.id).toBe(s.venue.waiter.id);
  });

  it('any waiter may acknowledge', async () => {
    const s = await scene();
    await auto(s);
    const id = await s.order();
    const seen = await s.secondWaiter
      .post(`${s.path(id)}/acknowledge`)
      .set(browser)
      .set('If-Match', '"1"');
    expect(seen.status).toBe(200);
    expect(seen.body.order.acknowledgedBy.id).toBe(s.venue.secondWaiter.id);
  });

  it('a PENDING order is not "seen": it is accepted or rejected, by anyone', async () => {
    const s = await scene();
    const id = await s.order();
    for (const agent of [s.waiter, s.secondWaiter, s.owner]) {
      const response = await agent
        .post(`${s.path(id)}/acknowledge`)
        .set(browser)
        .set('If-Match', '"0"');
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('INVALID_TRANSITION');
      expect(response.body.error.details.reason).toBe('accept_or_reject_instead');
    }
    const [row] = await sql<{ version: number; acknowledged_at: Date | null }>(
      'SELECT version, acknowledged_at FROM orders WHERE id = $1',
      [id],
    );
    expect(row).toEqual({ version: 0, acknowledged_at: null });
    expect((await eventsOf(id)).map((e) => e.type)).toEqual(['order.created']);
    // Accepting is what marks it as seen.
    expect((await s.move(s.waiter, id, { to: 'CONFIRMED' }, '"0"')).status).toBe(200);
    expect((await s.owner.get(s.path(id))).body.acknowledgedBy.id).toBe(s.venue.waiter.id);
  });

  it('a stale version is refused; a finished order has nothing to acknowledge', async () => {
    const s = await scene();
    await auto(s);
    const id = await s.order();
    await sql(`UPDATE orders SET version = version + 1, guest_note = guest_note WHERE id = $1`, [
      id,
    ]);
    const stale = await s.waiter
      .post(`${s.path(id)}/acknowledge`)
      .set(browser)
      .set('If-Match', '"1"');
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const done = await s.order();
    // Cancelled by the system path in the database, without anyone seeing it.
    await sql(
      `UPDATE orders SET status = 'CANCELLED', version = 2, cancel_reason = 'Sustav', cancel_reason_code = 'ASK_STAFF' WHERE id = $1`,
      [done],
    );
    const finished = await s.waiter
      .post(`${s.path(done)}/acknowledge`)
      .set(browser)
      .set('If-Match', '"2"');
    expect(finished.status).toBe(200);
    expect(finished.body.changed).toBe(false);
  });
});

describe('rate limit of order changes', () => {
  // In a hook, not in the test: starting and closing an app takes up to 25 s
  // when the whole suite runs, the test itself about 2 s.
  let limited: TestApp;

  beforeAll(async () => {
    limited = await createTestApp({
      database: 'orders_rate',
      rateLimits: { orderWritePerUser: { limit: 2, windowSeconds: 600 } },
    });
  });

  afterAll(async () => {
    await limited.close();
  });

  it('limits changes per user and fails open', async () => {
    {
      const venue = await createVenue(limited, 'Rate');
      const waiter = await signIn(limited, venue.waiter.email);
      const guest = await seatGuest(limited, venue.venueId);
      const id = (
        await placeOrder(guest.agent, {
          items: [{ productId: venue.secondProductId, quantity: 1 }],
          expectedTotal: 320,
        })
      ).body.id as string;
      const path = `${API}/venues/${venue.venueId}/orders/${id}`;
      expect(
        (
          await waiter
            .post(`${path}/transitions`)
            .set(browser)
            .set('If-Match', '"0"')
            .send({ to: 'CONFIRMED' })
        ).status,
      ).toBe(200);
      expect(
        (
          await waiter
            .post(`${path}/transitions`)
            .set(browser)
            .set('If-Match', '"1"')
            .send({ to: 'CANCELLED', reasonCode: 'ASK_STAFF', reason: 'Gost otišao' })
        ).status,
      ).toBe(200);
      const third = await waiter.post(`${path}/acknowledge`).set(browser).set('If-Match', '"2"');
      expect(third.status).toBe(429);
      expect((await waiter.get(path)).status).toBe(200);
    }
  });
});
