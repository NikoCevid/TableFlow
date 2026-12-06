import { uuidv7 } from '@tableflow/shared';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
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
 * The regression of A-182's order flow, the café's: one order from a guest to
 * accepted, as every role, the guest, the board, the status history and the
 * outbox see it; ids and times left out. Written for A-205 (a café stays
 * exactly as it was), kept by A-208 (TableFlow is for cafés only): the same
 * reviewed snapshot passes on 3ffcd9b, the last commit before A-205.
 */

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ database: 'order_flow_regression' });
});

afterAll(async () => {
  await t.close();
});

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

  // A-212 C, the one intended change: "Dovršeno" for the table delivers it.
  const finish = await agents.waiter
    .post(`${API}/venues/${venue.venueId}/tables/${guest.table.id}/finish`)
    .set(browser)
    .set('Idempotency-Key', uuidv7())
    .send();
  const guestAfter = await guest.agent.get(`${API}/guest/orders/${orderId}`);
  const boardAfter = (
    await agents.waiter.get(`${API}/venues/${venue.venueId}/orders`).query({ board: 'true' })
  ).body.items as { id: string }[];
  const historyAfter = await t.db.owner.query<{ from_status: string | null; to_status: string }>(
    `SELECT from_status, to_status FROM order_status_history WHERE order_id = $1
      ORDER BY created_at, id`,
    [orderId],
  );
  const eventsAfter = await t.db.owner.query<{ type: string }>(
    'SELECT type FROM outbox_events WHERE aggregate_id = $1 ORDER BY seq',
    [orderId],
  );
  const finished = {
    status: finish.status,
    delivered: (finish.body.delivered as { status: string }[]).map((order) => order.status),
    orderStatus: (await agents.waiter.get(path)).body.status as string,
    allowedAfter: (await allowed()) as Record<string, string[]>,
    // "Dovršeno" ends the table's sessions: the guest is told why (the guest
    // app says the order was delivered and thanks them).
    guestAfter: {
      status: guestAfter.status,
      reason: (guestAfter.body as { error?: { details?: { reason?: string } } }).error?.details
        ?.reason,
    },
    onBoard: boardAfter.some((order) => order.id === orderId),
    history: historyAfter.rows.slice(history.rows.length),
    events: eventsAfter.rows.slice(events.rows.length).map((row) => row.type),
  };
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
    finished,
  };
}

describe("a café's order flow (A-182)", () => {
  it('one order, from the guest to accepted', async () => {
    const cafe = await createVenue(t, 'Cafe');

    // REVIEWED: A-182, the café's order flow, as it was before A-205 (ef28dcd);
    // changed on purpose by A-212 C only in `finished` ("Dovršeno" for the table).
    expect(await journey(cafe)).toMatchInlineSnapshot(`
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
        "finished": {
          "allowedAfter": {
            "kitchen": [],
            "manager": [],
            "owner": [],
            "waiter": [],
          },
          "delivered": [
            "DELIVERED",
          ],
          "events": [
            "order.delivered",
          ],
          "guestAfter": {
            "reason": "table_finished",
            "status": 401,
          },
          "history": [
            {
              "from_status": "CONFIRMED",
              "to_status": "DELIVERED",
            },
          ],
          "onBoard": false,
          "orderStatus": "DELIVERED",
          "status": 200,
        },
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
  });
});
