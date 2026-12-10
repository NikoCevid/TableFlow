import { businessDate, uuidv7 } from '@tableflow/shared';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RateLimiter } from '../src/infra/rate-limit/rate-limiter.ts';
import {
  API,
  type SeatedGuest,
  type TestApp,
  type VenueWithUsers,
  browser,
  appInHooks,
  createTestApp,
  createVenue,
  placeOrder,
  rotateQr,
  scan,
  seatGuest,
  setTableOrdering,
  setupAgent,
  signIn,
  waitForBlockedStatement,
} from './support/harness.ts';

let t: TestApp;

// Low caps, so that the tests about them stay small: 2 per guest, 3 per table.
beforeAll(async () => {
  t = await createTestApp({
    database: 'guest_orders',
    env: { GUEST_OPEN_ORDERS_PER_SESSION_MAX: '2', GUEST_OPEN_ORDERS_PER_TABLE_MAX: '3' },
  });
});

afterAll(async () => {
  await t.close();
});

interface Scene {
  readonly venue: VenueWithUsers;
  readonly staff: supertest.Agent;
  /** The platform administrator who sets the venue up (menu, tables, QR). */
  readonly setup: supertest.Agent;
  readonly guest: SeatedGuest;
}

let sceneCounter = 0;
async function scene(): Promise<Scene> {
  sceneCounter += 1;
  const venue = await createVenue(t, `GuestOrders${String(sceneCounter)}`);
  const staff = await signIn(t, venue.owner.email);
  const guest = await seatGuest(t, venue.venueId);
  return { venue, staff, setup: await setupAgent(t), guest };
}

/** Espresso with oat milk x2 and a cappuccino: (250 + 30) x 2 + 320 = 880. */
const basket = (s: Scene) => ({
  items: [
    { productId: s.venue.productId, quantity: 2, modifierIds: [s.venue.modifierId] },
    { productId: s.venue.secondProductId, quantity: 1 },
  ],
  expectedTotal: 880,
});

const sql = <R extends object>(text: string, params: unknown[] = []) =>
  t.db.owner.query<R>(text, params).then((result) => result.rows);

const countOrders = async (venueId: string) =>
  Number(
    (await sql<{ n: string }>('SELECT count(*) AS n FROM orders WHERE venue_id = $1', [venueId]))[0]
      ?.n,
  );

const patchAs = async (staff: supertest.Agent, path: string, body: Record<string, unknown>) => {
  const etag = (await staff.get(path)).headers.etag!;
  return staff.patch(path).set(browser).set('If-Match', etag).send(body);
};

describe('placing an order', () => {
  it('the server prices it, numbers it, files it, and tells the guest', async () => {
    const s = await scene();
    const response = await placeOrder(s.guest.agent, { ...basket(s), guestNote: '  Bez šećera  ' });
    expect(response.status).toBe(201);
    expect(response.headers['idempotent-replayed']).toBeUndefined();
    const order = response.body as Record<string, unknown> & { id: string; items: unknown[] };
    expect(Object.keys(order).sort()).toEqual([
      'cancelReasonCode',
      'createdAt',
      'currency',
      'guestNote',
      'id',
      'items',
      'number',
      'status',
      'totalGross',
      'version',
    ]);
    expect(order).toMatchObject({
      number: 1,
      status: 'PENDING',
      version: 0,
      currency: 'EUR',
      totalGross: 880,
      guestNote: 'Bez šećera',
    });
    expect(order.items).toEqual([
      {
        productName: 'Espresso',
        productNameI18n: expect.objectContaining({ hr: 'Espresso' }) as unknown,
        quantity: 2,
        unitPriceGross: 250,
        modifiersTotalGross: 30,
        lineTotalGross: 560,
        note: null,
        modifiers: [
          {
            name: 'Zobeno mlijeko',
            nameI18n: expect.objectContaining({ hr: 'Zobeno mlijeko' }) as unknown,
            groupName: 'Mlijeko',
            priceDeltaGross: 30,
          },
        ],
      },
      {
        productName: 'Cappuccino',
        productNameI18n: expect.objectContaining({ hr: 'Cappuccino' }) as unknown,
        quantity: 1,
        unitPriceGross: 320,
        modifiersTotalGross: 0,
        lineTotalGross: 320,
        note: null,
        modifiers: [],
      },
    ]);
    // Nothing a guest does not need, and nothing that reads like a receipt or a payment.
    const text = JSON.stringify(order);
    for (const absent of [
      s.venue.venueId,
      s.guest.table.id,
      'tableId',
      'guestSessionId',
      // The staff's own text; the guest gets only cancelReasonCode (A-201).
      '"cancelReason"',
    ]) {
      expect(text).not.toContain(absent);
    }
    expect(text).not.toMatch(/receipt|paid|payment|tax|vat|fiscal|racun|račun/i);

    // The database has the whole graph, priced by the server.
    // ::text: the raw driver would turn a DATE into local midnight of the test process.
    const [row] = await sql<{
      table_id: string;
      status: string;
      total_gross: number;
      currency: string;
      business_date: string;
      guest_note: string;
    }>('SELECT *, business_date::text AS business_date FROM orders WHERE id = $1', [order.id]);
    expect(row).toMatchObject({
      table_id: s.guest.table.id,
      status: 'PENDING',
      total_gross: 880,
      currency: 'EUR',
      guest_note: 'Bez šećera',
    });
    expect(row?.business_date).toBe(businessDate(t.clock.now(), 'Europe/Zagreb', 300));
    const items = await sql<{
      product_name_snapshot: string;
      line_total_gross: number;
      position: number;
    }>(
      'SELECT product_name_snapshot, line_total_gross, position FROM order_items WHERE order_id = $1 ORDER BY position',
      [order.id],
    );
    expect(items).toEqual([
      { product_name_snapshot: 'Espresso', line_total_gross: 560, position: 0 },
      { product_name_snapshot: 'Cappuccino', line_total_gross: 320, position: 1 },
    ]);
    const history = await sql<{
      from_status: string | null;
      to_status: string;
      actor_type: string;
    }>('SELECT from_status, to_status, actor_type FROM order_status_history WHERE order_id = $1', [
      order.id,
    ]);
    expect(history).toEqual([{ from_status: null, to_status: 'PENDING', actor_type: 'GUEST' }]);
    const events = await sql<{ type: string; seq: string; payload: unknown }>(
      'SELECT type, seq, payload FROM outbox_events WHERE aggregate_id = $1',
      [order.id],
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'order.created',
      payload: { version: 0, status: 'PENDING' },
    });
    const audit = await sql<{
      action: string;
      actor_type: string;
      actor_user_id: string | null;
      actor_guest_session_id: string | null;
    }>(
      'SELECT action, actor_type, actor_user_id, actor_guest_session_id FROM audit_logs WHERE entity_id = $1',
      [order.id],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'order.created',
      actor_type: 'GUEST',
      actor_user_id: null,
    });
    expect(audit[0]?.actor_guest_session_id).not.toBeNull();
  });

  it('numbers orders 1, 2, 3 per venue and business day, independently of other venues', async () => {
    const one = await scene();
    const two = await scene();
    const numbers: number[] = [];
    for (const s of [one, one, two]) {
      const guest =
        s === one && numbers.length === 1 ? await seatGuest(t, s.venue.venueId) : s.guest;
      const response = await placeOrder(guest.agent, basket(s));
      expect(response.status).toBe(201);
      numbers.push((response.body as { number: number }).number);
    }
    expect(numbers).toEqual([1, 2, 1]);
  });

  it('a new business day starts numbering again', async () => {
    const s = await scene();
    expect((await placeOrder(s.guest.agent, basket(s))).body.number).toBe(1);
    // Move past the next 05:00 in Zagreb (at most 24 h + a little).
    const before = businessDate(t.clock.now(), 'Europe/Zagreb', 300);
    while (businessDate(t.clock.now(), 'Europe/Zagreb', 300) === before) t.clock.advanceMinutes(60);
    const guest = await seatGuest(t, s.venue.venueId);
    const next = await placeOrder(guest.agent, basket(s));
    expect(next.status).toBe(201);
    expect(next.body.number).toBe(1);
  });

  it('two guests at the same table order independently', async () => {
    const s = await scene();
    const other = await seatGuest(t, s.venue.venueId, s.guest.table);
    const [a, b] = await Promise.all([
      placeOrder(s.guest.agent, basket(s)),
      placeOrder(other.agent, {
        items: [{ productId: s.venue.secondProductId, quantity: 1 }],
        expectedTotal: 320,
      }),
    ]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.id).not.toBe(b.body.id);
    expect(
      ((await s.guest.agent.get(`${API}/guest/orders`)).body as { id: string }[]).map((o) => o.id),
    ).toEqual([a.body.id]);
    expect(
      ((await other.agent.get(`${API}/guest/orders`)).body as { id: string }[]).map((o) => o.id),
    ).toEqual([b.body.id]);
  });
});

describe("prices are the server's", () => {
  it('a price sent by the client is refused', async () => {
    const s = await scene();
    const response = await placeOrder(s.guest.agent, {
      items: [{ productId: s.venue.secondProductId, quantity: 1, priceGross: 1 } as never],
      expectedTotal: 1,
    });
    expect(response.status).toBe(422);
    expect(await countOrders(s.venue.venueId)).toBe(0);
  });

  it('a price that changed since the guest saw it: 409 with the new amounts, nothing created, the key reusable', async () => {
    const s = await scene();
    const raised = await patchAs(
      s.setup,
      `${API}/venues/${s.venue.venueId}/products/${s.venue.secondProductId}`,
      {
        priceGross: 350,
      },
    );
    expect(raised.status).toBe(200);
    const key = uuidv7();
    const stale = await placeOrder(s.guest.agent, basket(s), key);
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('PRICE_CHANGED');
    expect(stale.body.error.details).toMatchObject({
      expectedTotal: 880,
      totalGross: 910,
      currency: 'EUR',
      items: [
        {
          line: 0,
          productId: s.venue.productId,
          unitPriceGross: 250,
          modifiersTotalGross: 30,
          lineTotalGross: 560,
        },
        { line: 1, productId: s.venue.secondProductId, unitPriceGross: 350, lineTotalGross: 350 },
      ],
    });
    expect(await countOrders(s.venue.venueId)).toBe(0);
    expect(await sql('SELECT 1 FROM idempotency_keys WHERE key = $1', [key])).toEqual([]);

    // The guest agrees to the new total (same key: the failed attempt left nothing behind).
    const agreed = await placeOrder(s.guest.agent, { ...basket(s), expectedTotal: 910 }, key);
    expect(agreed.status).toBe(201);
    expect(agreed.body).toMatchObject({ number: 1, totalGross: 910 });
  });

  it('a lowered price is a change too: the guest must see what they pay', async () => {
    const s = await scene();
    await patchAs(s.setup, `${API}/venues/${s.venue.venueId}/products/${s.venue.secondProductId}`, {
      priceGross: 300,
    });
    const response = await placeOrder(s.guest.agent, basket(s));
    expect(response.status).toBe(409);
    expect(response.body.error.details.totalGross).toBe(860);
  });

  it('the order keeps the price and the name it was placed at, whatever the menu does later', async () => {
    const s = await scene();
    const placed = await placeOrder(s.guest.agent, basket(s));
    await patchAs(s.setup, `${API}/venues/${s.venue.venueId}/products/${s.venue.secondProductId}`, {
      priceGross: 999,
      name: { hr: 'Novo ime' },
    });
    const read = await s.guest.agent.get(`${API}/guest/orders/${placed.body.id as string}`);
    expect(read.body).toMatchObject({ totalGross: 880 });
    expect(read.body.items[1]).toMatchObject({ productName: 'Cappuccino', unitPriceGross: 320 });
  });
});

describe('what cannot be ordered', () => {
  it.each([
    [
      'sold out',
      (s: Scene) =>
        patchAs(s.setup, `${API}/venues/${s.venue.venueId}/products/${s.venue.secondProductId}`, {
          available: false,
        }),
    ],
    [
      'switched off',
      (s: Scene) =>
        patchAs(s.setup, `${API}/venues/${s.venue.venueId}/products/${s.venue.secondProductId}`, {
          active: false,
        }),
    ],
    [
      'in a hidden category',
      (s: Scene) =>
        patchAs(s.setup, `${API}/venues/${s.venue.venueId}/categories/${s.venue.categoryId}`, {
          active: false,
        }),
    ],
    [
      'deleted',
      async (s: Scene) => {
        const path = `${API}/venues/${s.venue.venueId}/products/${s.venue.secondProductId}`;
        const etag = (await s.setup.get(path)).headers.etag!;
        return s.setup.delete(path).set(browser).set('If-Match', etag);
      },
    ],
  ])(
    'a product that is %s: 409 PRODUCT_UNAVAILABLE naming it, nothing created',
    async (_name, change) => {
      const s = await scene();
      expect([200, 204]).toContain((await change(s)).status);
      const response = await placeOrder(s.guest.agent, basket(s));
      expect(response.status).toBe(409);
      expect(response.body.error.code).toBe('PRODUCT_UNAVAILABLE');
      expect(response.body.error.details.unavailable).toContainEqual({
        line: 1,
        productId: s.venue.secondProductId,
      });
      expect(await countOrders(s.venue.venueId)).toBe(0);
    },
  );

  it('a modifier that is sold out', async () => {
    const s = await scene();
    await patchAs(
      s.setup,
      `${API}/venues/${s.venue.venueId}/modifier-groups/${s.venue.modifierGroupId}/modifiers/${s.venue.modifierId}`,
      {
        available: false,
      },
    );
    const response = await placeOrder(s.guest.agent, basket(s));
    expect(response.status).toBe(409);
    expect(response.body.error.details.unavailable).toEqual([
      { line: 0, productId: s.venue.productId, modifierId: s.venue.modifierId },
    ]);
  });

  it("another venue's product, or one that never existed", async () => {
    const s = await scene();
    const other = await scene();
    for (const productId of [other.venue.secondProductId, uuidv7()]) {
      const response = await placeOrder(s.guest.agent, {
        items: [{ productId, quantity: 1 }],
        expectedTotal: 320,
      });
      expect(response.status).toBe(409);
      expect(response.body.error.details.unavailable).toEqual([{ line: 0, productId }]);
    }
    // A modifier of another venue on this venue's product.
    const foreign = await placeOrder(s.guest.agent, {
      items: [{ productId: s.venue.productId, quantity: 1, modifierIds: [other.venue.modifierId] }],
      expectedTotal: 280,
    });
    expect(foreign.status).toBe(409);
    expect(await countOrders(s.venue.venueId)).toBe(0);
  });

  it('a selection that breaks a group rule is a 422 naming the line and the group', async () => {
    const s = await scene();
    const base = `${API}/venues/${s.venue.venueId}`;
    const size = await s.setup
      .post(`${base}/modifier-groups`)
      .set(browser)
      .send({ name: { hr: 'Veličina' }, minSelect: 1, maxSelect: 1 });
    const sizeId = size.body.id as string;
    const small = await s.setup
      .post(`${base}/modifier-groups/${sizeId}/modifiers`)
      .set(browser)
      .send({ name: { hr: 'Mala' } });
    await s.setup
      .post(`${base}/modifier-groups/${sizeId}/modifiers`)
      .set(browser)
      .send({ name: { hr: 'Velika' } });
    await patchAs(s.setup, `${base}/products/${s.venue.secondProductId}`, {
      modifierGroupIds: [sizeId],
    });

    const missing = await placeOrder(s.guest.agent, {
      items: [{ productId: s.venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    expect(missing.status).toBe(422);
    expect(missing.body.error.details).toEqual({
      reason: 'invalid_selection',
      issues: [{ path: 'items.0.modifierIds', message: 'too_few', groupId: sizeId }],
    });
    const twice = await placeOrder(s.guest.agent, {
      items: [
        {
          productId: s.venue.secondProductId,
          quantity: 1,
          modifierIds: [small.body.id as string, small.body.id as string],
        },
      ],
      expectedTotal: 320,
    });
    expect(twice.status).toBe(422);
    expect(twice.body.error.details.issues[0].message).toBe('duplicate_modifier');
    const ok = await placeOrder(s.guest.agent, {
      items: [
        { productId: s.venue.secondProductId, quantity: 1, modifierIds: [small.body.id as string] },
      ],
      expectedTotal: 320,
    });
    expect(ok.status).toBe(201);
  });

  it('a modifier of a group the product does not offer, or of a group switched off', async () => {
    const s = await scene();
    const base = `${API}/venues/${s.venue.venueId}`;
    // The cappuccino has no milk group: oat milk on it is not on the menu.
    const unattached = await placeOrder(s.guest.agent, {
      items: [
        { productId: s.venue.secondProductId, quantity: 1, modifierIds: [s.venue.modifierId] },
      ],
      expectedTotal: 350,
    });
    expect(unattached.status).toBe(409);
    expect(unattached.body.error.details.unavailable).toEqual([
      { line: 0, productId: s.venue.secondProductId, modifierId: s.venue.modifierId },
    ]);
    // The espresso's milk group switched off: its modifiers are not offered either.
    expect(
      (
        await patchAs(s.setup, `${base}/modifier-groups/${s.venue.modifierGroupId}`, {
          active: false,
        })
      ).status,
    ).toBe(200);
    const inactive = await placeOrder(s.guest.agent, basket(s));
    expect(inactive.status).toBe(409);
    expect(inactive.body.error.details.unavailable).toEqual([
      { line: 0, productId: s.venue.productId, modifierId: s.venue.modifierId },
    ]);
    // Without the modifier, the espresso is fine.
    const plain = await placeOrder(s.guest.agent, {
      items: [{ productId: s.venue.productId, quantity: 1 }],
      expectedTotal: 250,
    });
    expect(plain.status).toBe(201);
    expect(await countOrders(s.venue.venueId)).toBe(1);
  });

  it('an order larger than an order may be is refused cleanly', async () => {
    const s = await scene();
    await patchAs(s.setup, `${API}/venues/${s.venue.venueId}/products/${s.venue.secondProductId}`, {
      priceGross: 100_000_000,
    });
    const response = await placeOrder(s.guest.agent, {
      items: [{ productId: s.venue.secondProductId, quantity: 21 }],
      expectedTotal: 2_000_000_000,
    });
    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual({ reason: 'order_too_large' });
    expect(await countOrders(s.venue.venueId)).toBe(0);
  });
});

describe('the table and the session must still be usable', () => {
  it('ordering paused on the table: 409 ORDERING_PAUSED, the menu still works', async () => {
    const s = await scene();
    const paused = await setTableOrdering(s.staff, s.venue.venueId, s.guest.table.id, false);
    expect(paused.status).toBe(200);
    const response = await placeOrder(s.guest.agent, basket(s));
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ORDERING_PAUSED');
    expect(await countOrders(s.venue.venueId)).toBe(0);
    expect((await s.guest.agent.get(`${API}/guest/menu`)).status).toBe(200);
  });

  it('an expired session, a rotated code and a deactivated table: 401 SESSION_EXPIRED', async () => {
    const expired = await scene();
    t.clock.advanceMinutes(181);
    expect((await placeOrder(expired.guest.agent, basket(expired))).body.error.code).toBe(
      'SESSION_EXPIRED',
    );

    const rotated = await scene();
    expect(
      (await rotateQr(rotated.setup, rotated.venue.venueId, rotated.guest.table.id)).status,
    ).toBe(201);
    expect((await placeOrder(rotated.guest.agent, basket(rotated))).status).toBe(401);

    const deactivated = await scene();
    await patchAs(
      deactivated.setup,
      `${API}/venues/${deactivated.venue.venueId}/tables/${deactivated.guest.table.id}`,
      {
        active: false,
      },
    );
    expect((await placeOrder(deactivated.guest.agent, basket(deactivated))).status).toBe(401);
    for (const s of [expired, rotated, deactivated])
      expect(await countOrders(s.venue.venueId)).toBe(0);
  });

  it('a code revoked while the order is on its way in: refused under the table lock', async () => {
    const s = await scene();
    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM tables WHERE id = $1 FOR UPDATE', [s.guest.table.id]);
      // The request has passed authentication and waits for the table.
      const pending = placeOrder(s.guest.agent, basket(s)).then((r) => r);
      await waitForBlockedStatement(t);
      await blocker.query(
        `UPDATE qr_codes SET status = 'REVOKED' WHERE table_id = $1 AND status = 'ACTIVE'`,
        [s.guest.table.id],
      );
      await blocker.query('COMMIT');
      const response = await pending;
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('SESSION_EXPIRED');
    } finally {
      blocker.release();
    }
    expect(await countOrders(s.venue.venueId)).toBe(0);
  });

  it('ordering paused while the order is on its way in: refused under the table lock', async () => {
    const s = await scene();
    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('UPDATE tables SET ordering_enabled = false WHERE id = $1', [
        s.guest.table.id,
      ]);
      const pending = placeOrder(s.guest.agent, basket(s)).then((r) => r);
      await waitForBlockedStatement(t);
      await blocker.query('COMMIT');
      expect((await pending).body.error.code).toBe('ORDERING_PAUSED');
    } finally {
      blocker.release();
    }
  });

  it('a menu change in progress is waited for: the order is priced after it', async () => {
    const s = await scene();
    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      // What a menu change holds while it runs.
      await blocker.query('SELECT 1 FROM venues WHERE id = $1 FOR NO KEY UPDATE', [
        s.venue.venueId,
      ]);
      await blocker.query('UPDATE products SET price_gross = 350 WHERE id = $1', [
        s.venue.secondProductId,
      ]);
      const pending = placeOrder(s.guest.agent, basket(s)).then((r) => r);
      await waitForBlockedStatement(t);
      await blocker.query('COMMIT');
      const response = await pending;
      expect(response.status).toBe(409);
      expect(response.body.error.details.totalGross).toBe(910);
    } finally {
      blocker.release();
    }
  });
});

describe('when the database is busy', () => {
  it('a table held too long: 409 CONFLICT busy_try_again with Retry-After; nothing created, the key reusable', async () => {
    const s = await scene();
    const key = uuidv7();
    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM tables WHERE id = $1 FOR UPDATE', [s.guest.table.id]);
      const response = await placeOrder(s.guest.agent, basket(s), key);
      expect(response.status).toBe(409);
      expect(response.headers['retry-after']).toBe('1');
      expect(response.body.error).toMatchObject({
        code: 'CONFLICT',
        details: { reason: 'busy_try_again' },
      });
      await blocker.query('ROLLBACK');
    } finally {
      blocker.release();
    }
    expect(await countOrders(s.venue.venueId)).toBe(0);
    const retry = await placeOrder(s.guest.agent, basket(s), key);
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
    expect(retry.body.number).toBe(1);
  }, 20_000);

  it('orders, scans and a QR rotation on the same table at once: no deadlock, no 500', async () => {
    const s = await scene();
    const others: SeatedGuest[] = [];
    for (let n = 0; n < 2; n += 1) others.push(await seatGuest(t, s.venue.venueId, s.guest.table));
    const work: Promise<supertest.Response>[] = [
      ...[s.guest, ...others].map((guest) =>
        placeOrder(guest.agent, {
          items: [{ productId: s.venue.secondProductId, quantity: 1 }],
          expectedTotal: 320,
        }),
      ),
      rotateQr(s.setup, s.venue.venueId, s.guest.table.id),
      scan(t, s.guest.table.token),
      patchAs(s.setup, `${API}/venues/${s.venue.venueId}/tables/${s.guest.table.id}`, {
        name: 'Terasa',
      }),
    ];
    const responses = await Promise.all(work);
    for (const response of responses) expect(response.status).toBeLessThan(500);
    const orders = responses.slice(0, 3);
    // Each order either got in before the rotation or was told its session ended.
    for (const response of orders) expect([201, 401]).toContain(response.status);
    expect(await countOrders(s.venue.venueId)).toBe(orders.filter((r) => r.status === 201).length);
    // Afterwards, nobody can order with the old code's sessions.
    expect((await placeOrder(s.guest.agent, basket(s))).status).toBe(401);
  });
});

describe('Idempotency-Key', () => {
  it('is required and must be a UUID', async () => {
    const s = await scene();
    const without = await s.guest.agent.post(`${API}/guest/orders`).set(browser).send(basket(s));
    expect(without.status).toBe(422);
    expect(without.body.error.details).toEqual({
      issues: [{ path: 'headers.idempotency-key', message: 'required' }],
    });
    for (const key of ['abc', 'x'.repeat(36), `${uuidv7()}x`]) {
      const bad = await placeOrder(s.guest.agent, basket(s), key);
      expect(bad.status).toBe(422);
      expect(bad.body.error.details).toEqual({
        issues: [{ path: 'headers.idempotency-key', message: 'invalid' }],
      });
    }
    expect(await countOrders(s.venue.venueId)).toBe(0);
  });

  it('the same request again (a retry, a double click) gets the same answer and creates nothing', async () => {
    const s = await scene();
    const key = uuidv7();
    const first = await placeOrder(s.guest.agent, basket(s), key);
    const again = await placeOrder(s.guest.agent, basket(s), key);
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
    expect(await countOrders(s.venue.venueId)).toBe(1);
    // The order number was not consumed twice.
    const next = await placeOrder(s.guest.agent, basket(s));
    expect(next.body.number).toBe(2);
    // The key order of the body does not matter.
    const reordered = await s.guest.agent
      .post(`${API}/guest/orders`)
      .set(browser)
      .set('Idempotency-Key', key)
      .send({ expectedTotal: 880, items: basket(s).items });
    expect(reordered.status).toBe(201);
    expect(reordered.body.id).toBe(first.body.id);
  });

  it('a retry after staff moved the order on gets the stored answer, not a new order', async () => {
    const s = await scene();
    const key = uuidv7();
    const first = await placeOrder(s.guest.agent, basket(s), key);
    const moved = await s.staff
      .post(`${API}/venues/${s.venue.venueId}/orders/${first.body.id as string}/transitions`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CONFIRMED' });
    expect(moved.status).toBe(200);
    const again = await placeOrder(s.guest.agent, basket(s), key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    // The answer to THAT request; the current state is one GET away.
    expect(again.body).toEqual(first.body);
    expect(again.body.status).toBe('PENDING');
    expect(
      (await s.guest.agent.get(`${API}/guest/orders/${first.body.id as string}`)).body.status,
    ).toBe('CONFIRMED');
    expect(await countOrders(s.venue.venueId)).toBe(1);
  });

  it('the same key with a different request: 422 IDEMPOTENCY_CONFLICT', async () => {
    const s = await scene();
    const key = uuidv7();
    expect((await placeOrder(s.guest.agent, basket(s), key)).status).toBe(201);
    const different = await placeOrder(
      s.guest.agent,
      { items: [{ productId: s.venue.secondProductId, quantity: 2 }], expectedTotal: 640 },
      key,
    );
    expect(different.status).toBe(422);
    expect(different.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await countOrders(s.venue.venueId)).toBe(1);
  });

  it('five identical requests at once: one order, five identical answers', async () => {
    const s = await scene();
    const key = uuidv7();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => placeOrder(s.guest.agent, basket(s), key)),
    );
    expect(responses.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(new Set(responses.map((r) => r.body.id as string)).size).toBe(1);
    expect(responses.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(4);
    expect(await countOrders(s.venue.venueId)).toBe(1);
    expect(
      await sql('SELECT 1 FROM outbox_events WHERE venue_id = $1', [s.venue.venueId]),
    ).toHaveLength(1);
  });

  it('keys belong to one guest session: another guest using the same key places their own order', async () => {
    const s = await scene();
    const other = await seatGuest(t, s.venue.venueId, s.guest.table);
    const key = uuidv7();
    const mine = await placeOrder(s.guest.agent, basket(s), key);
    const theirs = await placeOrder(other.agent, basket(s), key);
    expect([mine.status, theirs.status]).toEqual([201, 201]);
    expect(theirs.body.id).not.toBe(mine.body.id);
    expect(theirs.headers['idempotent-replayed']).toBeUndefined();
  });
});

describe('open-order caps (spam protection)', () => {
  it('a guest may have only so many orders not yet accepted; accepting or rejecting one makes room', async () => {
    const s = await scene();
    const first = await placeOrder(s.guest.agent, basket(s));
    expect(first.status).toBe(201);
    const second = await placeOrder(s.guest.agent, basket(s));
    expect(second.status).toBe(201);
    const third = await placeOrder(s.guest.agent, basket(s));
    expect(third.status).toBe(409);
    expect(third.body.error.details).toEqual({
      reason: 'too_many_open_orders',
      scope: 'session',
      limit: 2,
    });

    const path = (id: unknown) =>
      `${API}/venues/${s.venue.venueId}/orders/${id as string}/transitions`;
    const confirm = await s.staff
      .post(path(second.body.id))
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CONFIRMED' });
    expect(confirm.status).toBe(200);
    expect((await placeOrder(s.guest.agent, basket(s))).status).toBe(201);
    expect((await placeOrder(s.guest.agent, basket(s))).status).toBe(409);

    const reject = await s.staff
      .post(path(first.body.id))
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CANCELLED', reasonCode: 'ASK_STAFF' });
    expect(reject.status).toBe(200);
    expect((await placeOrder(s.guest.agent, basket(s))).status).toBe(201);
  });

  it('in AUTO mode an order counts as open until a member of staff has seen it', async () => {
    const s = await scene();
    await sql(`UPDATE venues SET acceptance_mode = 'AUTO' WHERE id = $1`, [s.venue.venueId]);
    const first = await placeOrder(s.guest.agent, basket(s));
    expect(first.body).toMatchObject({ status: 'CONFIRMED', version: 1 });
    expect((await placeOrder(s.guest.agent, basket(s))).status).toBe(201);
    expect((await placeOrder(s.guest.agent, basket(s))).status).toBe(409);
    const ack = await s.staff
      .post(`${API}/venues/${s.venue.venueId}/orders/${first.body.id as string}/acknowledge`)
      .set(browser)
      .set('If-Match', '"1"');
    expect(ack.status).toBe(200);
    expect((await placeOrder(s.guest.agent, basket(s))).status).toBe(201);
  });

  it('a table too, across all its guests; exact when they all order at once', async () => {
    const s = await scene();
    const guests = [s.guest];
    for (let n = 0; n < 5; n += 1) guests.push(await seatGuest(t, s.venue.venueId, s.guest.table));
    const responses = await Promise.all(guests.map((guest) => placeOrder(guest.agent, basket(s))));
    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 201, 201, 409, 409, 409]);
    for (const refused of responses.filter((r) => r.status === 409)) {
      expect(refused.body.error.details).toEqual({
        reason: 'too_many_open_orders',
        scope: 'table',
        limit: 3,
      });
    }
    // Numbers are consecutive whatever the interleaving.
    expect(
      responses
        .filter((r) => r.status === 201)
        .map((r) => r.body.number as number)
        .sort(),
    ).toEqual([1, 2, 3]);
    // Another table of the venue is not affected.
    const elsewhere = await seatGuest(t, s.venue.venueId);
    expect((await placeOrder(elsewhere.agent, basket(s))).status).toBe(201);
  });
});

/** What an answer to placing an order says, for a readable failure. */
const answerOf = (r: supertest.Response) => ({
  status: r.status,
  reason: (r.body as { error?: { details?: { reason?: string } } }).error?.details?.reason,
  number: (r.body as { number?: number }).number,
});

/**
 * Sends as the guest's app does (A-185): "busy, try again" (409 busy_try_again,
 * which created nothing) is sent again with the same Idempotency-Key, at most
 * three times in all; every other answer is final.
 */
async function placeLikeTheApp(
  guest: SeatedGuest,
  body: Parameters<typeof placeOrder>[1],
): Promise<{ final: supertest.Response; answers: ReturnType<typeof answerOf>[] }> {
  const key = uuidv7();
  const answers: ReturnType<typeof answerOf>[] = [];
  for (let attempt = 1; ; attempt += 1) {
    const response = await placeOrder(guest.agent, body, key);
    answers.push(answerOf(response));
    if (attempt >= 3 || answerOf(response).reason !== 'busy_try_again') {
      return { final: response, answers };
    }
  }
}

describe('many guests at once', () => {
  // 2026-11-30 this failed once under the full `pnpm check`, while other suites
  // waited 60 s on the database: one answer was not 201, and the assertion did
  // not say which. Under a stalled database the one non-201 answer this valid
  // basket can get is "busy, try again" (a lock waited for 5 s, or the whole
  // transaction 15 s), which created nothing and which the app sends again. So
  // this test sends as the app does and asserts what matters: every order
  // made, numbered 1..10, each once. Every answer is printed if it fails.
  it('ten tables ordering at the same moment get the numbers 1..10, each once', async () => {
    const s = await scene();
    const guests: SeatedGuest[] = [];
    for (let n = 0; n < 10; n += 1) guests.push(await seatGuest(t, s.venue.venueId));
    const placed = await Promise.all(guests.map((guest) => placeLikeTheApp(guest, basket(s))));
    const trail = JSON.stringify(placed.map((p) => p.answers));
    expect(
      placed.every((p) => p.final.status === 201),
      trail,
    ).toBe(true);
    expect(
      placed.map((p) => p.final.body.number as number).sort((a, b) => a - b),
      trail,
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const seqs = await sql<{ seq: string }>(
      'SELECT seq FROM outbox_events WHERE venue_id = $1 ORDER BY seq',
      [s.venue.venueId],
    );
    expect(seqs.map((row) => Number(row.seq))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it('ten at once while five tables are held too long: five made, five busy and nothing of them; sent again, 1..10 each once', async () => {
    const s = await scene();
    const guests: SeatedGuest[] = [];
    for (let n = 0; n < 10; n += 1) guests.push(await seatGuest(t, s.venue.venueId));
    const keys = guests.map(() => uuidv7());
    const held = guests.slice(0, 5);
    const blocker = await t.db.owner.connect();
    let first: supertest.Response[];
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM tables WHERE id = ANY($1::uuid[]) FOR UPDATE', [
        held.map((guest) => guest.table.id),
      ]);
      first = await Promise.all(
        guests.map((guest, i) => placeOrder(guest.agent, basket(s), keys[i])),
      );
      await blocker.query('ROLLBACK');
    } finally {
      blocker.release();
    }
    // The held five: busy, Retry-After, nothing written; the others: made, 1..5.
    expect(first.slice(0, 5).map(answerOf)).toEqual(
      Array.from({ length: 5 }, () => ({
        status: 409,
        reason: 'busy_try_again',
        number: undefined,
      })),
    );
    expect(first.slice(0, 5).every((r) => r.headers['retry-after'] === '1')).toBe(true);
    expect(
      first
        .slice(5)
        .map((r) => r.body.number as number)
        .sort((a, b) => a - b),
    ).toEqual([1, 2, 3, 4, 5]);
    expect(await countOrders(s.venue.venueId)).toBe(5);

    // Sent again with the same keys: made now, 6..10; the five made before replay.
    const again = await Promise.all(
      guests.map((guest, i) => placeOrder(guest.agent, basket(s), keys[i])),
    );
    expect(again.every((r) => r.status === 201)).toBe(true);
    expect(again.slice(5).every((r) => r.headers['idempotent-replayed'] === 'true')).toBe(true);
    expect(again.slice(5).map((r) => r.body.number)).toEqual(
      first.slice(5).map((r) => r.body.number),
    );
    expect(
      again
        .slice(0, 5)
        .map((r) => r.body.number as number)
        .sort((a, b) => a - b),
    ).toEqual([6, 7, 8, 9, 10]);
    const numbers = await sql<{ number: number }>(
      'SELECT number FROM orders WHERE venue_id = $1 ORDER BY number',
      [s.venue.venueId],
    );
    expect(numbers.map((row) => row.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const seqs = await sql<{ seq: string }>(
      'SELECT seq FROM outbox_events WHERE venue_id = $1 ORDER BY seq',
      [s.venue.venueId],
    );
    expect(seqs.map((row) => Number(row.seq))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  }, 30_000);
});

describe('AUTO acceptance', () => {
  it('the venue accepts the order at once; staff have still to see it', async () => {
    const s = await scene();
    await t.db.owner.query(`UPDATE venues SET acceptance_mode = 'AUTO' WHERE id = $1`, [
      s.venue.venueId,
    ]);
    const response = await placeOrder(s.guest.agent, basket(s));
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ status: 'CONFIRMED', version: 1 });
    const id = response.body.id as string;
    expect(
      await sql(
        'SELECT from_status, to_status, actor_type FROM order_status_history WHERE order_id = $1 ORDER BY created_at, id',
        [id],
      ),
    ).toEqual([
      { from_status: null, to_status: 'PENDING', actor_type: 'GUEST' },
      { from_status: 'PENDING', to_status: 'CONFIRMED', actor_type: 'SYSTEM' },
    ]);
    const events = await sql<{ type: string; seq: string }>(
      'SELECT type, seq FROM outbox_events WHERE aggregate_id = $1 ORDER BY seq',
      [id],
    );
    expect(events.map((e) => e.type)).toEqual(['order.created', 'order.confirmed']);
    expect(Number(events[1]?.seq) - Number(events[0]?.seq)).toBe(1);
    const [row] = await sql<{ acknowledged_at: Date | null }>(
      'SELECT acknowledged_at FROM orders WHERE id = $1',
      [id],
    );
    expect(row?.acknowledged_at).toBeNull();
  });
});

describe("reading one's own orders", () => {
  it("a guest sees their own orders, newest first, and nobody else's", async () => {
    const s = await scene();
    const first = await placeOrder(s.guest.agent, basket(s));
    const second = await placeOrder(s.guest.agent, {
      items: [{ productId: s.venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    const list = await s.guest.agent.get(`${API}/guest/orders`);
    expect(list.status).toBe(200);
    expect((list.body as { id: string }[]).map((o) => o.id)).toEqual([
      second.body.id,
      first.body.id,
    ]);
    expect(
      (await s.guest.agent.get(`${API}/guest/orders/${first.body.id as string}`)).body,
    ).toEqual(first.body);

    const neighbour = await seatGuest(t, s.venue.venueId, s.guest.table);
    expect((await neighbour.agent.get(`${API}/guest/orders`)).body).toEqual([]);
    const elsewhere = await scene();
    for (const agent of [neighbour.agent, elsewhere.guest.agent]) {
      const response = await agent.get(`${API}/guest/orders/${first.body.id as string}`);
      expect(response.status).toBe(404);
    }
    expect((await s.guest.agent.get(`${API}/guest/orders/not-a-uuid`)).status).toBe(404);
    expect((await t.request().get(`${API}/guest/orders`)).status).toBe(401);
    // Staff use their own routes; a staff session is not a guest.
    expect((await s.staff.get(`${API}/guest/orders`)).status).toBe(401);
  });

  it('follows the status as staff move it on, and never shows a cancellation reason', async () => {
    const s = await scene();
    const placed = await placeOrder(s.guest.agent, basket(s));
    const id = placed.body.id as string;
    const staffPath = `${API}/venues/${s.venue.venueId}/orders/${id}/transitions`;
    expect(
      (await s.staff.post(staffPath).set(browser).set('If-Match', '"0"').send({ to: 'CONFIRMED' }))
        .status,
    ).toBe(200);
    expect((await s.guest.agent.get(`${API}/guest/orders/${id}`)).body).toMatchObject({
      status: 'CONFIRMED',
      version: 1,
    });
    expect(
      (
        await s.staff
          .post(staffPath)
          .set(browser)
          .set('If-Match', '"1"')
          .send({ to: 'CANCELLED', reasonCode: 'ASK_STAFF', reason: 'Nestalo mlijeka' })
      ).status,
    ).toBe(200);
    const read = await s.guest.agent.get(`${API}/guest/orders/${id}`);
    expect(read.body).toMatchObject({ status: 'CANCELLED', version: 2 });
    expect(JSON.stringify(read.body)).not.toContain('Nestalo mlijeka');
  });
});

describe('rate limits', () => {
  let down = false;
  const memory = new Map<string, number>();
  const limiter: RateLimiter = {
    hit: (key, limit) => {
      if (down) return Promise.reject(new Error('redis is down'));
      const count = (memory.get(key) ?? 0) + 1;
      memory.set(key, count);
      return Promise.resolve({ allowed: count <= limit, count, retryAfterSeconds: 60 });
    },
  };
  const rateApp = appInHooks({
    database: 'guest_orders_rate',
    rateLimiter: limiter,
    rateLimits: { guestOrderCreatePerSession: { limit: 2, windowSeconds: 600 } },
    env: { GUEST_OPEN_ORDERS_PER_SESSION_MAX: '10', GUEST_OPEN_ORDERS_PER_TABLE_MAX: '10' },
  });

  it('placing orders is limited per session and FAILS CLOSED', async () => {
    const app = rateApp();
    {
      const venue = await createVenue(app, 'Rate');
      const guest = await seatGuest(app, venue.venueId);
      const body = {
        items: [{ productId: venue.secondProductId, quantity: 1 }],
        expectedTotal: 320,
      };
      const statuses = [];
      for (let n = 0; n < 3; n += 1) statuses.push((await placeOrder(guest.agent, body)).status);
      expect(statuses).toEqual([201, 201, 429]);

      const other = await seatGuest(app, venue.venueId);
      down = true;
      const refused = await placeOrder(other.agent, body);
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('RATE_LIMITED');
      const orders = await app.db.owner.query('SELECT 1 FROM orders WHERE venue_id = $1', [
        venue.venueId,
      ]);
      expect(orders.rowCount).toBe(2);
    }
  });
});
