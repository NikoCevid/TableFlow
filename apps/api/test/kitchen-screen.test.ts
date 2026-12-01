import { uuidv7 } from '@tableflow/shared';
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
  placeOrder,
  seatGuest,
  signIn,
} from './support/harness.ts';

/**
 * A-205 phase 2d: the kitchen screen's API. Accepted, unfinished kitchen
 * orders with only their kitchen lines, the oldest acceptance first; a café
 * has no kitchen screen (409). The kitchen takes its two steps through the
 * orders' transitions; a waiter serves.
 */

let t: TestApp;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({
    database: 'kitchen_screen',
    env: { GUEST_OPEN_ORDERS_PER_SESSION_MAX: '50', GUEST_OPEN_ORDERS_PER_TABLE_MAX: '500' },
  });
});

afterAll(async () => {
  await t.close();
});

interface Scene {
  readonly venue: VenueWithUsers;
  readonly dishId: string;
  readonly agents: Record<'owner' | 'manager' | 'waiter' | 'kitchen', supertest.Agent>;
  readonly guest: SeatedGuest;
}

/** A restaurant (kitchen flow and stations) with "Jela" in the kitchen and a dish, Gulaš (900). */
async function scene(features: readonly string[] = ['kitchen_flow', 'stations']): Promise<Scene> {
  counter += 1;
  const venue = await createVenue(t, `Kuhinja${String(counter)}`);
  for (const feature of features) {
    await t.db.owner.query('INSERT INTO venue_features (venue_id, feature) VALUES ($1, $2)', [
      venue.venueId,
      feature,
    ]);
  }
  const categoryId = uuidv7();
  const dishId = uuidv7();
  await t.db.owner.query(
    `INSERT INTO categories (id, venue_id, name_i18n, station) VALUES ($1, $2, '{"hr":"Jela"}', 'KITCHEN')`,
    [categoryId, venue.venueId],
  );
  await t.db.owner.query(
    `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross)
     VALUES ($1, $2, $3, '{"hr":"Gulaš"}', 900)`,
    [dishId, venue.venueId, categoryId],
  );
  const agents = {
    owner: await signIn(t, venue.owner.email),
    manager: await signIn(t, venue.manager.email),
    waiter: await signIn(t, venue.waiter.email),
    kitchen: await signIn(t, venue.kitchen.email),
  };
  return { venue, dishId, agents, guest: await seatGuest(t, agents.owner, venue.venueId) };
}

const orderPath = (s: Scene, id: string) => `${API}/venues/${s.venue.venueId}/orders/${id}`;
const kitchenPath = (s: Scene, id = '') =>
  `${API}/venues/${s.venue.venueId}/kitchen/orders${id === '' ? '' : `/${id}`}`;

async function place(
  s: Scene,
  items: { productId: string; quantity: number; note?: string }[],
  total: number,
  guestNote?: string,
) {
  const placed = await placeOrder(s.guest.agent, {
    items,
    expectedTotal: total,
    ...(guestNote === undefined ? {} : { guestNote }),
  });
  expect(placed.status, JSON.stringify(placed.body)).toBe(201);
  return placed.body.id as string;
}

async function move(s: Scene, agent: supertest.Agent, id: string, to: string) {
  const etag = (await agent.get(orderPath(s, id))).headers.etag ?? '"0"';
  return agent
    .post(`${orderPath(s, id)}/transitions`)
    .set(browser)
    .set('If-Match', etag)
    .send({ to });
}

interface KitchenItem {
  id: string;
  status: string;
  acceptedAt: string | null;
  guestNote: string | null;
  allowedTransitions: string[];
  items: { productName: string; station?: string; note: string | null }[];
}

const list = async (s: Scene, agent = s.agents.kitchen) =>
  (await agent.get(kitchenPath(s))).body.items as KitchenItem[];

describe('the kitchen screen', () => {
  it('a café has none: 409 feature_disabled; nothing else changes', async () => {
    const s = await scene([]);
    const response = await s.agents.kitchen.get(kitchenPath(s));
    expect([response.status, response.body.error?.details]).toEqual([
      409,
      { reason: 'feature_disabled', feature: 'kitchen_flow' },
    ]);
  });

  it('shows accepted kitchen orders with their kitchen lines only, the notes as written', async () => {
    const s = await scene();
    const coffee = { productId: s.venue.secondProductId, quantity: 1 };
    const mixed = await place(
      s,
      [coffee, { productId: s.dishId, quantity: 2, note: 'bez luka, alergija' }],
      320 + 1800,
      'Alergija na orašaste plodove',
    );
    const drinksOnly = await place(s, [coffee], 320);
    // Waiting for acceptance: not the kitchen's yet.
    expect(await list(s)).toEqual([]);
    expect((await move(s, s.agents.waiter, mixed, 'CONFIRMED')).status).toBe(200);
    expect((await move(s, s.agents.waiter, drinksOnly, 'CONFIRMED')).status).toBe(200);

    const [only, ...rest] = await list(s);
    expect(rest).toEqual([]);
    expect(only).toMatchObject({
      id: mixed,
      status: 'CONFIRMED',
      guestNote: 'Alergija na orašaste plodove',
      allowedTransitions: ['IN_PREPARATION'],
      items: [{ productName: 'Gulaš', station: 'KITCHEN', note: 'bez luka, alergija' }],
    });
    expect(only?.acceptedAt).not.toBeNull();
    // The drinks-only order is a café order: no kitchen view of it.
    expect((await s.agents.kitchen.get(kitchenPath(s, drinksOnly))).status).toBe(404);
  });

  it('the oldest acceptance first, whatever the order of placing', async () => {
    const s = await scene();
    const dish = [{ productId: s.dishId, quantity: 1 }];
    const first = await place(s, dish, 900);
    const second = await place(s, dish, 900);
    await move(s, s.agents.waiter, second, 'CONFIRMED');
    await move(s, s.agents.waiter, first, 'CONFIRMED');
    expect((await list(s)).map((order) => order.id)).toEqual([second, first]);
  });

  it('the kitchen starts and finishes; the waiter serves; then it leaves the screen', async () => {
    const s = await scene();
    const id = await place(s, [{ productId: s.dishId, quantity: 1 }], 900);
    await move(s, s.agents.waiter, id, 'CONFIRMED');
    expect((await move(s, s.agents.kitchen, id, 'IN_PREPARATION')).status).toBe(200);
    expect((await list(s))[0]).toMatchObject({
      status: 'IN_PREPARATION',
      allowedTransitions: ['READY'],
    });
    expect((await move(s, s.agents.kitchen, id, 'READY')).status).toBe(200);
    // Serving is the waiter's.
    expect((await move(s, s.agents.kitchen, id, 'DELIVERED')).status).toBe(403);
    expect((await list(s))[0]).toMatchObject({ status: 'READY', allowedTransitions: [] });
    expect((await move(s, s.agents.waiter, id, 'DELIVERED')).status).toBe(200);
    expect(await list(s)).toEqual([]);
    // One order alone: the screen learns it was served.
    const one = await s.agents.kitchen.get(kitchenPath(s, id));
    expect([one.status, one.body.status, one.headers.etag]).toEqual([200, 'DELIVERED', '"4"']);
    // Nothing was outside the kitchen.
    const history = await t.db.owner.query<{ outside_kitchen: boolean }>(
      'SELECT outside_kitchen FROM order_status_history WHERE order_id = $1',
      [id],
    );
    expect(history.rows.every((row) => !row.outside_kitchen)).toBe(true);
  });

  it('without stations, the whole order is the kitchen’s', async () => {
    const s = await scene(['kitchen_flow']);
    const id = await place(
      s,
      [
        { productId: s.venue.secondProductId, quantity: 1 },
        { productId: s.dishId, quantity: 1 },
      ],
      1220,
    );
    await move(s, s.agents.waiter, id, 'CONFIRMED');
    expect((await list(s))[0]?.items.map((line) => line.productName)).toEqual([
      'Cappuccino',
      'Gulaš',
    ]);
  });
});
