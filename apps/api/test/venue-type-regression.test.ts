import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTestApp,
  createUser,
  createVenue,
  placeOrder,
  seatGuest,
  signIn,
} from './support/harness.ts';

/**
 * A-205 phase 1, the regression: a café behaves exactly as before the venue
 * types (A-182's order flow), and a restaurant, whose features are all
 * planned, behaves exactly like the café. One order goes through both venues
 * and every answer that is not an id or a time must be the same.
 */

let t: TestApp;
let admin: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'venue_type_regression' });
  const user = await createUser(t, 'platform@example.test', 'Platform', { platformAdmin: true });
  admin = await signIn(t, user.email);
});

afterAll(async () => {
  await t.close();
});

/** Makes the venue a restaurant with its profile, as the platform does, and the planned features of phase 1 on. */
async function makeRestaurant(venue: VenueWithUsers): Promise<void> {
  const url = `${API}/venues/${venue.venueId}`;
  const version = (await admin.get(url)).body.version as number;
  const changed = await admin
    .put(`${url}/type`)
    .set(browser)
    .set('If-Match', `"${String(version)}"`)
    .send({ venueType: 'RESTAURANT', applyProfile: true });
  expect(changed.status).toBe(200);
  // A-205 phase 2: planned features are not turned on by a profile. A phase 1
  // restaurant may still have these two on: they change nothing.
  for (const feature of ['allergens', 'time_availability']) {
    await t.db.owner.query('INSERT INTO venue_features (venue_id, feature) VALUES ($1, $2)', [
      venue.venueId,
      feature,
    ]);
  }
  expect((await admin.get(url)).body.features).toEqual(['allergens', 'time_availability']);
}

/** One order from a guest to accepted, as everyone sees it; ids and times left out. */
async function journey(venue: VenueWithUsers) {
  const agents = {
    owner: await signIn(t, venue.owner.email),
    manager: await signIn(t, venue.manager.email),
    waiter: await signIn(t, venue.waiter.email),
    kitchen: await signIn(t, venue.kitchen.email),
  };
  const guest = await seatGuest(t, agents.owner, venue.venueId);
  const placed = await placeOrder(guest.agent, {
    items: [{ productId: venue.secondProductId, quantity: 1 }],
    expectedTotal: 320,
  });
  expect(placed.status).toBe(201);
  const orderId = placed.body.id as string;
  const path = `${API}/venues/${venue.venueId}/orders/${orderId}`;

  const allowed = async () =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(agents).map(async ([role, agent]) => [
          role,
          (await agent.get(path)).body.allowedTransitions as string[],
        ]),
      ),
    );
  const move = async (agent: supertest.Agent, body: Record<string, unknown>) => {
    const etag = (await agent.get(path)).headers.etag ?? '"0"';
    const response = await agent
      .post(`${path}/transitions`)
      .set(browser)
      .set('If-Match', etag)
      .send(body);
    return {
      status: response.status,
      code: (response.body as { error?: { code?: string } }).error?.code ?? null,
      // The order as it is after the attempt.
      orderStatus: (await agent.get(path)).body.status as string,
    };
  };

  const pending = await allowed();
  const guestPending = (await guest.agent.get(`${API}/guest/orders/${orderId}`)).body.status;
  // The kitchen tries to start preparing a waiting order: not in this flow.
  const kitchenEarly = await move(agents.kitchen, { to: 'IN_PREPARATION' });
  const accept = await move(agents.waiter, { to: 'CONFIRMED' });
  const confirmed = await allowed();
  // And once accepted: A-182 has no kitchen steps.
  const kitchenLate = await move(agents.kitchen, { to: 'IN_PREPARATION' });
  const waiterServes = await move(agents.waiter, { to: 'DELIVERED' });
  const guestConfirmed = (await guest.agent.get(`${API}/guest/orders/${orderId}`)).body.status;
  const board = (
    await agents.waiter.get(`${API}/venues/${venue.venueId}/orders`).query({ board: 'true' })
  ).body.items as { id: string; status: string }[];
  const history = await t.db.owner.query<{ from_status: string | null; to_status: string }>(
    `SELECT from_status, to_status FROM order_status_history WHERE order_id = $1
      ORDER BY created_at, id`,
    [orderId],
  );
  const events = await t.db.owner.query<{ type: string }>(
    'SELECT type FROM outbox_events WHERE aggregate_id = $1 ORDER BY seq',
    [orderId],
  );
  return {
    pending,
    guestPending,
    kitchenEarly,
    accept,
    confirmed,
    kitchenLate,
    waiterServes,
    guestConfirmed,
    onBoard: board.filter((order) => order.id === orderId).map((order) => order.status),
    history: history.rows,
    events: events.rows.map((row) => row.type),
  };
}

describe('a café and a restaurant in phase 1 (A-205)', () => {
  it('one order: the café is A-182 exactly, and the restaurant is the café', async () => {
    const cafe = await createVenue(t, 'Cafe');
    const restaurant = await createVenue(t, 'Restaurant');
    await makeRestaurant(restaurant);

    const inCafe = await journey(cafe);
    // REVIEWED: A-182, the café's order flow, as it was before venue types.
    expect(inCafe).toMatchInlineSnapshot(`
      {
        "accept": {
          "code": null,
          "orderStatus": "CONFIRMED",
          "status": 200,
        },
        "confirmed": {
          "kitchen": [],
          "manager": [
            "CANCELLED",
          ],
          "owner": [
            "CANCELLED",
          ],
          "waiter": [
            "CANCELLED",
          ],
        },
        "events": [
          "order.created",
          "order.confirmed",
        ],
        "guestConfirmed": "CONFIRMED",
        "guestPending": "PENDING",
        "history": [
          {
            "from_status": null,
            "to_status": "PENDING",
          },
          {
            "from_status": "PENDING",
            "to_status": "CONFIRMED",
          },
        ],
        "kitchenEarly": {
          "code": "INVALID_TRANSITION",
          "orderStatus": "PENDING",
          "status": 409,
        },
        "kitchenLate": {
          "code": "INVALID_TRANSITION",
          "orderStatus": "CONFIRMED",
          "status": 409,
        },
        "onBoard": [
          "CONFIRMED",
        ],
        "pending": {
          "kitchen": [],
          "manager": [
            "CONFIRMED",
            "CANCELLED",
          ],
          "owner": [
            "CONFIRMED",
            "CANCELLED",
          ],
          "waiter": [
            "CONFIRMED",
            "CANCELLED",
          ],
        },
        "waiterServes": {
          "code": "INVALID_TRANSITION",
          "orderStatus": "CONFIRMED",
          "status": 409,
        },
      }
    `);
    expect(await journey(restaurant)).toEqual(inCafe);
  });
});
