import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  type SeatedGuest,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTestApp,
  createVenue,
  deleteTable,
  placeOrder,
  seatGuest,
  signIn,
} from './support/harness.ts';

/**
 * A-205 phase 2a: the kitchen flow. A venue with `kitchen_flow` makes kitchen
 * orders: accepted, in preparation, ready, served. The kitchen takes its two
 * steps, waiters accept and serve; an OWNER or MANAGER may take the kitchen's
 * steps from the board (the tablet is down), marked and audited. An order
 * keeps the flow it was made with. A café is untouched (venue-type-regression).
 */

let t: TestApp;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({
    database: 'kitchen_flow',
    env: { GUEST_OPEN_ORDERS_PER_SESSION_MAX: '50', GUEST_OPEN_ORDERS_PER_TABLE_MAX: '500' },
  });
});

afterAll(async () => {
  await t.close();
});

interface Scene {
  readonly venue: VenueWithUsers;
  readonly agents: Record<'owner' | 'manager' | 'waiter' | 'kitchen', supertest.Agent>;
  readonly guest: SeatedGuest;
  order(): Promise<string>;
  path(orderId: string): string;
  move(agent: supertest.Agent, orderId: string, to: string): Promise<supertest.Response>;
}

/** A venue with the kitchen flow on (in the database: the feature is still planned). */
async function scene(kitchenFlow = true): Promise<Scene> {
  counter += 1;
  const venue = await createVenue(t, `Kitchen${String(counter)}`);
  if (kitchenFlow) {
    await t.db.owner.query(
      `INSERT INTO venue_features (venue_id, feature) VALUES ($1, 'kitchen_flow')`,
      [venue.venueId],
    );
  }
  const agents = {
    owner: await signIn(t, venue.owner.email),
    manager: await signIn(t, venue.manager.email),
    waiter: await signIn(t, venue.waiter.email),
    kitchen: await signIn(t, venue.kitchen.email),
  };
  const guest = await seatGuest(t, agents.owner, venue.venueId);
  const s: Scene = {
    venue,
    agents,
    guest,
    async order() {
      const placed = await placeOrder(guest.agent, {
        items: [{ productId: venue.secondProductId, quantity: 1 }],
        expectedTotal: 320,
      });
      expect(placed.status).toBe(201);
      return placed.body.id as string;
    },
    path: (orderId) => `${API}/venues/${venue.venueId}/orders/${orderId}`,
    async move(agent, orderId, to) {
      const etag = (await agent.get(s.path(orderId))).headers.etag ?? '"0"';
      return agent
        .post(`${s.path(orderId)}/transitions`)
        .set(browser)
        .set('If-Match', etag)
        .send({ to });
    },
  };
  return s;
}

const allowed = async (s: Scene, orderId: string) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(s.agents).map(async ([role, agent]) => [
        role,
        (await agent.get(s.path(orderId))).body.allowedTransitions as string[],
      ]),
    ),
  );

const history = async (orderId: string) =>
  (
    await t.db.owner.query<{ to_status: string; outside_kitchen: boolean }>(
      `SELECT to_status, outside_kitchen FROM order_status_history WHERE order_id = $1
        ORDER BY created_at, id`,
      [orderId],
    )
  ).rows;

describe('a kitchen order', () => {
  it('is made with the flow of its venue; a café order is not', async () => {
    const kitchen = await scene(true);
    const cafe = await scene(false);
    const k = await kitchen.order();
    const c = await cafe.order();
    expect((await kitchen.agents.waiter.get(kitchen.path(k))).body.flow).toBe('kitchen');
    expect((await cafe.agents.waiter.get(cafe.path(c))).body.flow).toBe('simple');
    expect((await kitchen.guest.agent.get(`${API}/guest/orders/${k}`)).body.flow).toBe('kitchen');
    const rows = await t.db.owner.query<{ id: string; kitchen_flow: boolean }>(
      'SELECT id, kitchen_flow FROM orders WHERE id = ANY($1::uuid[])',
      [[k, c]],
    );
    expect(Object.fromEntries(rows.rows.map((row) => [row.id, row.kitchen_flow]))).toEqual({
      [k]: true,
      [c]: false,
    });
  });

  it('accepted, in preparation, ready, served: the waiter accepts and serves, the kitchen cooks', async () => {
    const s = await scene();
    const id = await s.order();
    expect(await allowed(s, id)).toEqual({
      owner: ['CONFIRMED', 'CANCELLED'],
      manager: ['CONFIRMED', 'CANCELLED'],
      waiter: ['CONFIRMED', 'CANCELLED'],
      kitchen: [],
    });
    expect((await s.move(s.agents.waiter, id, 'CONFIRMED')).status).toBe(200);
    expect(await allowed(s, id)).toEqual({
      owner: ['IN_PREPARATION', 'CANCELLED'],
      manager: ['IN_PREPARATION', 'CANCELLED'],
      waiter: ['CANCELLED'],
      kitchen: ['IN_PREPARATION'],
    });
    // The waiter never takes the kitchen's step.
    const waiterCooks = await s.move(s.agents.waiter, id, 'IN_PREPARATION');
    expect(waiterCooks.status).toBe(403);
    expect(waiterCooks.body.error.details).toEqual({ reason: 'transition_not_allowed_for_role' });
    expect((await s.move(s.agents.kitchen, id, 'IN_PREPARATION')).status).toBe(200);
    expect(await allowed(s, id)).toEqual({
      owner: ['READY', 'CANCELLED'],
      manager: ['READY', 'CANCELLED'],
      waiter: [],
      kitchen: ['READY'],
    });
    expect((await s.move(s.agents.kitchen, id, 'READY')).status).toBe(200);
    // The kitchen never serves.
    expect((await s.move(s.agents.kitchen, id, 'DELIVERED')).status).toBe(403);
    expect((await s.move(s.agents.waiter, id, 'DELIVERED')).status).toBe(200);

    expect(await history(id)).toEqual([
      { to_status: 'PENDING', outside_kitchen: false },
      { to_status: 'CONFIRMED', outside_kitchen: false },
      { to_status: 'IN_PREPARATION', outside_kitchen: false },
      { to_status: 'READY', outside_kitchen: false },
      { to_status: 'DELIVERED', outside_kitchen: false },
    ]);
    const events = await t.db.owner.query<{ type: string }>(
      'SELECT type FROM outbox_events WHERE aggregate_id = $1 ORDER BY seq',
      [id],
    );
    expect(events.rows.map((row) => row.type)).toEqual([
      'order.created',
      'order.confirmed',
      'order.preparing',
      'order.ready',
      'order.delivered',
    ]);
    // The guest followed it to the end.
    expect((await s.guest.agent.get(`${API}/guest/orders/${id}`)).body.status).toBe('DELIVERED');
    expect(
      await t.db.owner.query(
        `SELECT 1 FROM audit_logs WHERE entity_id = $1 AND action = 'order.kitchen_step_outside'`,
        [id],
      ),
    ).toMatchObject({ rowCount: 0 });
  });

  it('the kitchen tablet is down: the manager takes the kitchen steps, marked and audited', async () => {
    const s = await scene();
    const id = await s.order();
    await s.move(s.agents.waiter, id, 'CONFIRMED');
    expect((await s.move(s.agents.manager, id, 'IN_PREPARATION')).status).toBe(200);
    expect((await s.move(s.agents.owner, id, 'READY')).status).toBe(200);
    expect((await s.move(s.agents.waiter, id, 'DELIVERED')).status).toBe(200);
    expect(await history(id)).toEqual([
      { to_status: 'PENDING', outside_kitchen: false },
      { to_status: 'CONFIRMED', outside_kitchen: false },
      { to_status: 'IN_PREPARATION', outside_kitchen: true },
      { to_status: 'READY', outside_kitchen: true },
      { to_status: 'DELIVERED', outside_kitchen: false },
    ]);
    const detail = await s.agents.owner.get(s.path(id));
    expect(
      (detail.body.history as { toStatus: string; outsideKitchen: boolean }[]).map((entry) => [
        entry.toStatus,
        entry.outsideKitchen,
      ]),
    ).toEqual([
      ['PENDING', false],
      ['CONFIRMED', false],
      ['IN_PREPARATION', true],
      ['READY', true],
      ['DELIVERED', false],
    ]);
    const audits = await t.db.owner.query<{ actor_type: string; before: unknown; after: unknown }>(
      `SELECT actor_type, before, after FROM audit_logs
        WHERE entity_id = $1 AND action = 'order.kitchen_step_outside' ORDER BY created_at, id`,
      [id],
    );
    expect(audits.rows).toEqual([
      { actor_type: 'STAFF', before: { status: 'CONFIRMED' }, after: { status: 'IN_PREPARATION' } },
      { actor_type: 'STAFF', before: { status: 'IN_PREPARATION' }, after: { status: 'READY' } },
    ]);
  });

  it('stays on the board and in play until served, however long; a café order leaves after 15 minutes', async () => {
    const s = await scene();
    const cafe = await scene(false);
    const k = await s.order();
    const c = await cafe.order();
    await s.move(s.agents.waiter, k, 'CONFIRMED');
    await s.move(s.agents.kitchen, k, 'IN_PREPARATION');
    await s.move(s.agents.kitchen, k, 'READY');
    await cafe.move(cafe.agents.waiter, c, 'CONFIRMED');
    // The test clock only moves forward: the tests after this one seat new guests.
    t.clock.advanceMinutes(180);
    const board = async (scene_: Scene) =>
      (
        (await scene_.agents.waiter.get(`${API}/venues/${scene_.venue.venueId}/orders?board=true`))
          .body.items as { id: string }[]
      ).map((order) => order.id);
    expect(await board(s)).toContain(k);
    expect(await board(cafe)).not.toContain(c);
    // In play: its table cannot be deleted; the café's can.
    expect((await deleteTable(s.agents.owner, s.venue.venueId, s.guest.table.id)).status).toBe(409);
    // Served: off the board.
    await s.move(s.agents.waiter, k, 'DELIVERED');
    expect(await board(s)).not.toContain(k);
  });

  it('keeps its flow when the feature is turned off; new orders are café orders', async () => {
    const s = await scene();
    const before = await s.order();
    await t.db.owner.query(
      `DELETE FROM venue_features WHERE venue_id = $1 AND feature = 'kitchen_flow'`,
      [s.venue.venueId],
    );
    const after = await s.order();
    expect((await s.agents.waiter.get(s.path(before))).body.flow).toBe('kitchen');
    expect((await s.agents.waiter.get(s.path(after))).body.flow).toBe('simple');
    await s.move(s.agents.waiter, before, 'CONFIRMED');
    expect((await s.move(s.agents.kitchen, before, 'IN_PREPARATION')).status).toBe(200);
    await s.move(s.agents.waiter, after, 'CONFIRMED');
    expect((await s.move(s.agents.kitchen, after, 'IN_PREPARATION')).status).toBe(409);
  });
});
