import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isImportantAuditAction } from '@tableflow/shared';
import {
  API,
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

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({
    database: 'reports',
    env: { GUEST_OPEN_ORDERS_PER_SESSION_MAX: '50', GUEST_OPEN_ORDERS_PER_TABLE_MAX: '500' },
  });
});

afterAll(async () => {
  await t.close();
});

/** What the worker does on its schedule. */
const rollup = async () => {
  for (;;) {
    const result = await t.db.worker.query<{ outcome: string }>(
      'SELECT worker_analytics_rollup_day() AS outcome',
    );
    if (result.rows[0]?.outcome !== 'computed') return;
  }
};

let counter = 0;
interface Scene {
  readonly venue: VenueWithUsers;
  readonly owner: supertest.Agent;
  readonly waiter: supertest.Agent;
  readonly guest: SeatedGuest;
  order(productId: string, quantity: number, expectedTotal: number): Promise<string>;
  move(orderId: string, to: string, reason?: string): Promise<void>;
}

async function scene(): Promise<Scene> {
  counter += 1;
  const venue = await createVenue(t, `Reports${String(counter)}`);
  const owner = await signIn(t, venue.owner.email);
  const waiter = await signIn(t, venue.waiter.email);
  const guest = await seatGuest(t, venue.venueId);
  return {
    venue,
    owner,
    waiter,
    guest,
    async order(productId, quantity, expectedTotal) {
      const response = await placeOrder(guest.agent, {
        items: [{ productId, quantity }],
        expectedTotal,
      });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return response.body.id as string;
    },
    async move(orderId, to, reason) {
      const current = await owner.get(`${API}/venues/${venue.venueId}/orders/${orderId}`);
      const response = await owner
        .post(`${API}/venues/${venue.venueId}/orders/${orderId}/transitions`)
        .set(browser)
        .set('If-Match', `"${String(current.body.version)}"`)
        .send({
          to,
          ...(to === 'CANCELLED' ? { reasonCode: 'ASK_STAFF' } : {}),
          ...(reason === undefined ? {} : { reason }),
        });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
    },
  };
}

describe('GET /venues/:venueId/analytics', () => {
  it('reports the aggregates of the business days: counts, informative totals, products, hours', async () => {
    const s = await scene();
    const { venueId } = s.venue;
    const first = await s.order(s.venue.productId, 2, 2 * s.venue.productPrice);
    // Still waiting to be accepted: placed, but not realised (A-181).
    const second = await s.order(s.venue.secondProductId, 1, 320);
    const third = await s.order(s.venue.productId, 1, s.venue.productPrice);
    await s.move(first, 'CONFIRMED');
    await s.move(third, 'CANCELLED');
    const order = await s.owner.get(`${API}/venues/${venueId}/orders/${second}`);
    const day = order.body.businessDate as string;
    const url = `${API}/venues/${venueId}/analytics?from=${day}&to=${day}`;

    // Before the worker ran: nothing yet, and "being updated".
    const before = await s.owner.get(url);
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ ordersPlaced: 0, pending: true, computedAt: null });

    await rollup();
    const response = await s.owner.get(url);
    expect(response.status).toBe(200);
    const expectedTotal = 2 * s.venue.productPrice;
    expect(response.body).toMatchObject({
      from: day,
      to: day,
      currency: 'EUR',
      ordersPlaced: 3,
      ordersCancelled: 1,
      ordersDelivered: 0,
      ordersAccepted: 1,
      totalGross: expectedTotal,
      averageGross: expectedTotal,
      pending: false,
      days: [{ businessDate: day, ordersPlaced: 3, ordersCancelled: 1, totalGross: expectedTotal }],
    });
    expect(response.body.computedAt).toEqual(expect.any(String));
    expect(response.body.hours).toHaveLength(24);
    expect(
      (response.body.hours as { orders: number }[]).reduce((sum, hour) => sum + hour.orders, 0),
    ).toBe(3);
    // Neither the cancelled nor the waiting order counts in products or totals.
    expect(response.body.topProducts).toEqual([
      {
        productId: s.venue.productId,
        name: expect.any(String),
        quantity: 2,
        totalGross: 2 * s.venue.productPrice,
      },
    ]);
  });

  it('lists every day of the period, also the empty ones', async () => {
    const s = await scene();
    const response = await s.owner.get(
      `${API}/venues/${s.venue.venueId}/analytics?from=2026-02-27&to=2026-03-02`,
    );
    expect(response.status).toBe(200);
    expect(
      (response.body.days as { businessDate: string }[]).map((day) => day.businessDate),
    ).toEqual(['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02']);
    expect(response.body).toMatchObject({
      ordersPlaced: 0,
      totalGross: 0,
      averageGross: null,
      topProducts: [],
      pending: false,
    });
  });

  it.each([
    ['from after to', 'from=2026-03-02&to=2026-03-01', 'from'],
    ['more than 92 days', 'from=2026-01-01&to=2026-04-03', 'to'],
    ['an impossible date', 'from=2026-02-30&to=2026-03-01', 'from'],
    ['a missing bound', 'from=2026-02-01', 'to'],
    ['an unknown parameter', 'from=2026-02-01&to=2026-02-02&venueId=x', ''],
  ])('refuses %s', async (_name, query, path) => {
    const s = await scene();
    const response = await s.owner.get(`${API}/venues/${s.venue.venueId}/analytics?${query}`);
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    if (path !== '') {
      expect(
        (response.body.error.details.issues as { path: string }[]).some((issue) =>
          issue.path.endsWith(path),
        ),
      ).toBe(true);
    }
  });

  it('92 days is the longest period', async () => {
    const s = await scene();
    const response = await s.owner.get(
      `${API}/venues/${s.venue.venueId}/analytics?from=2026-01-01&to=2026-04-02`,
    );
    expect(response.status).toBe(200);
    expect(response.body.days).toHaveLength(92);
  });

  it('a waiter may not read it; another venue cannot see it', async () => {
    const s = await scene();
    const other = await scene();
    await s.order(s.venue.productId, 1, s.venue.productPrice);
    await rollup();
    const query = 'from=2026-01-01&to=2026-03-31';
    expect((await s.waiter.get(`${API}/venues/${s.venue.venueId}/analytics?${query}`)).status).toBe(
      403,
    );
    expect(
      (await other.owner.get(`${API}/venues/${s.venue.venueId}/analytics?${query}`)).status,
    ).toBe(404);
  });
});

describe('GET /venues/:venueId/audit', () => {
  it('newest first, with the actor; never the IP hash, user agent or guest session', async () => {
    const s = await scene();
    const { venueId } = s.venue;
    await createTable(await setupAgent(t), venueId, { number: 'A1' });
    await s.order(s.venue.productId, 1, s.venue.productPrice);
    const response = await s.owner.get(`${API}/venues/${venueId}/audit?limit=100`);
    expect(response.status).toBe(200);
    const items = response.body.items as Record<string, unknown>[];
    expect(items.map((item) => item.action)).toEqual(
      expect.arrayContaining(['table.created', 'order.created']),
    );
    const ids = items.map((item) => item.id as string);
    expect([...ids].sort().reverse()).toEqual(ids);
    const table = items.find((item) => item.action === 'table.created');
    expect(table).toMatchObject({
      entityType: 'table',
      // Tables are the platform's to make since A-213.
      actorType: 'PLATFORM',
      actor: { id: expect.any(String) as unknown, name: 'Postavljanje' },
    });
    const guestOrder = items.find((item) => item.action === 'order.created');
    expect(guestOrder).toMatchObject({ actorType: 'GUEST', actor: null });
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual([
        'action',
        'actor',
        'actorType',
        'after',
        'before',
        'createdAt',
        'entityId',
        'entityType',
        'id',
        'requestId',
        'target',
      ]);
    }
    expect(JSON.stringify(response.body)).not.toMatch(/ipHash|ip_hash|userAgent|guestSession/);
  });

  it('filters by action, action family, entity type and local day; pages with a cursor', async () => {
    const s = await scene();
    const { venueId } = s.venue;
    for (const number of ['B1', 'B2', 'B3'])
      await createTable(await setupAgent(t), venueId, { number });
    const list = (query: string) => s.owner.get(`${API}/venues/${venueId}/audit?${query}`);
    const actions = async (query: string) =>
      ((await list(query)).body.items as { action: string }[]).map((item) => item.action);

    const family = await actions('action=table');
    expect(family.length).toBeGreaterThanOrEqual(3);
    expect(family.every((action) => action.startsWith('table.'))).toBe(true);
    // Three here and the one the guest was seated at.
    expect(await actions('action=table.created')).toEqual(Array(4).fill('table.created'));
    expect((await actions('entityType=table')).every((action) => action.startsWith('table.'))).toBe(
      true,
    );

    const first = await list('action=table.created&limit=3');
    expect(first.body.items).toHaveLength(3);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await list(
      `action=table.created&limit=3&cursor=${String(first.body.nextCursor)}`,
    );
    expect(second.body.items).toHaveLength(1);
    expect(second.body.nextCursor).toBeNull();
    const seen = [...first.body.items, ...second.body.items].map((item: { id: string }) => item.id);
    expect(new Set(seen).size).toBe(4);

    // Local days of the venue: today has the rows, a day long ago has none.
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zagreb' }).format(
      new Date(),
    );
    expect((await actions(`action=table.created&from=${today}&to=${today}`)).length).toBe(4);
    expect(await actions('action=table.created&from=2020-01-01&to=2020-01-02')).toEqual([]);
  });

  it('A-223: the important actions by default on the page, every one with scope=all', async () => {
    const s = await scene();
    const { venueId } = s.venue;
    const orderId = await s.order(s.venue.productId, 1, s.venue.productPrice);
    await s.move(orderId, 'CANCELLED');
    const actions = async (query: string) => {
      const response = await s.owner.get(`${API}/venues/${venueId}/audit?limit=100&${query}`);
      expect(response.status).toBe(200);
      return (response.body.items as { action: string }[]).map((item) => item.action);
    };
    const important = await actions('scope=important');
    expect(important).toContain('order.cancelled');
    expect(important).not.toContain('order.created');
    expect(important.every((action) => isImportantAuditAction(action))).toBe(true);
    const all = await actions('scope=all');
    expect(all).toEqual(expect.arrayContaining(['order.created', 'order.cancelled']));
    expect(await actions('')).toEqual(all);
    expect((await s.owner.get(`${API}/venues/${venueId}/audit?scope=most`)).status).toBe(422);
  });

  it('A-223: the actor carries the roles, the entry names its subject as it was then', async () => {
    const s = await scene();
    const { venueId, productId } = s.venue;
    const price = await s.owner
      .put(`${API}/venues/${venueId}/products/${productId}/price`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ priceGross: s.venue.productPrice + 20 });
    expect(price.status, JSON.stringify(price.body)).toBe(200);
    const orderId = await s.order(s.venue.secondProductId, 1, 320);
    await s.move(orderId, 'CANCELLED');
    const items = (await s.owner.get(`${API}/venues/${venueId}/audit?limit=100`)).body.items as {
      action: string;
      after: { subject?: unknown } | null;
    }[];
    const changed = items.find((item) => item.action === 'product.price_changed');
    expect(changed).toMatchObject({
      actorType: 'STAFF',
      actor: { roles: ['OWNER'] },
      after: { priceGross: s.venue.productPrice + 20, subject: { name: { hr: 'Espresso' } } },
      target: null,
    });
    const cancelled = items.find((item) => item.action === 'order.cancelled');
    expect(cancelled?.after?.subject).toEqual({
      order: expect.any(Number),
      table: { number: s.guest.table.number, name: null },
    });
    // A staff entry names the member it is about, read when the log is.
    await t.db.owner.query(
      `INSERT INTO audit_logs (id, venue_id, actor_type, actor_user_id, action, entity_type, entity_id)
       VALUES (gen_random_uuid(), $1, 'STAFF', $2, 'venue_member.role_changed', 'venue_member', $3)`,
      [venueId, s.venue.ownerUserId, s.venue.waiterMemberId],
    );
    const staff = (
      (await s.owner.get(`${API}/venues/${venueId}/audit?action=venue_member`)).body.items as {
        target: unknown;
      }[]
    )[0];
    expect(staff?.target).toEqual({ name: 'Waiter' });
  });

  it.each([
    'action=Table',
    'action=table.created.x',
    'action=a;drop',
    'entityType=table.x',
    'from=2026-03-02&to=2026-03-01',
    'limit=101',
    'cursor=nope',
  ])('refuses %s', async (query) => {
    const s = await scene();
    const response = await s.owner.get(`${API}/venues/${s.venue.venueId}/audit?${query}`);
    expect(response.status).toBe(422);
  });

  it('only owners; never the platform, never another venue', async () => {
    const s = await scene();
    const other = await scene();
    const platform = await signIn(t, s.venue.platform.email);
    expect((await platform.get(`${API}/venues/${s.venue.venueId}/audit`)).status).toBe(404);
    expect((await s.waiter.get(`${API}/venues/${s.venue.venueId}/audit`)).status).toBe(403);
    expect((await other.owner.get(`${API}/venues/${s.venue.venueId}/audit`)).status).toBe(404);
    // The other venue's own log has nothing of this one.
    const mine = await createTable(await setupAgent(t), s.venue.venueId, { number: 'C1' });
    const theirs = await other.owner.get(`${API}/venues/${other.venue.venueId}/audit?limit=100`);
    expect(theirs.status).toBe(200);
    expect(
      (theirs.body.items as { entityId: string | null }[]).filter(
        (item) => item.entityId === mine.id,
      ),
    ).toEqual([]);
  });
});
