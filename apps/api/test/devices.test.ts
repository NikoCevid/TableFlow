import { uuidv7 } from '@tableflow/shared';
import { REALTIME } from '@tableflow/types';
import type supertest from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
import { closeAllSockets, connect, eventually, recorder } from './support/realtime.ts';

/**
 * A-205 phase 2e: the device account. An OWNER or MANAGER pairs a kitchen
 * tablet with a one-time link; the tablet then reaches its venue's kitchen
 * screen, its station's lines and the kitchen's two steps, nothing else.
 * A revocation ends it at once, sockets included. The platform lists and
 * revokes, never pairs. Every pairing and revocation e-mails the managers.
 */

let t: TestApp;
let admin: supertest.Agent;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({
    database: 'devices',
    env: { GUEST_OPEN_ORDERS_PER_SESSION_MAX: '50', GUEST_OPEN_ORDERS_PER_TABLE_MAX: '500' },
  });
  admin = await signIn(
    t,
    (await createUser(t, 'uredaji@example.test', 'Platform', { platformAdmin: true })).email,
  );
});

afterEach(() => {
  closeAllSockets();
});

afterAll(async () => {
  await t.close();
});

interface Restaurant {
  readonly venue: VenueWithUsers;
  readonly owner: supertest.Agent;
  readonly dishId: string;
}

/** A restaurant with the kitchen flow and stations, and a dish in the kitchen (Gulaš, 900). */
async function restaurant(features = ['kitchen_flow', 'stations']): Promise<Restaurant> {
  counter += 1;
  const venue = await createVenue(t, `Uredaji${String(counter)}`);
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
  return { venue, owner: await signIn(t, venue.owner.email), dishId };
}

const devicesUrl = (r: Restaurant, path = '') => `${API}/venues/${r.venue.venueId}/devices${path}`;

async function createPairing(r: Restaurant, agent = r.owner, name = 'Kuhinja 1') {
  return agent.post(devicesUrl(r, '/pairings')).set(browser).send({ name });
}

const tokenOf = (url: string) => {
  const match = /\/pair#token=([A-Za-z0-9_-]{43})$/.exec(url);
  if (match?.[1] === undefined) throw new Error(`not a pairing link: ${url}`);
  return match[1];
};

/** A tablet: a fresh agent that consumed a new pairing link. */
async function pairedTablet(r: Restaurant) {
  const created = await createPairing(r);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const tablet = t.request();
  const paired = await tablet
    .post(`${API}/devices/pair`)
    .set(browser)
    .send({ token: tokenOf(created.body.url as string) });
  expect(paired.status).toBe(204);
  const cookie = (paired.headers['set-cookie'] as unknown as string[] | undefined)?.find((value) =>
    value.startsWith('tf_device='),
  );
  if (cookie === undefined) throw new Error('no device cookie');
  return { tablet, deviceId: created.body.device.id as string, cookie };
}

async function acceptedOrder(
  r: Restaurant,
  items: { productId: string; quantity: number }[],
  total: number,
) {
  const guest = await seatGuest(t, r.owner, r.venue.venueId);
  const placed = await placeOrder(guest.agent, { items, expectedTotal: total });
  expect(placed.status).toBe(201);
  const id = placed.body.id as string;
  const url = `${API}/venues/${r.venue.venueId}/orders/${id}`;
  const waiter = await signIn(t, r.venue.waiter.email);
  const etag = (await waiter.get(url)).headers.etag ?? '"0"';
  const accepted = await waiter
    .post(`${url}/transitions`)
    .set(browser)
    .set('If-Match', etag)
    .send({ to: 'CONFIRMED' });
  expect(accepted.status).toBe(200);
  return { id, waiter, url };
}

const kitchenUrl = (r: Restaurant, id = '') =>
  `${API}/venues/${r.venue.venueId}/kitchen/orders${id === '' ? '' : `/${id}`}`;

async function step(agent: supertest.Agent, r: Restaurant, id: string, to: string) {
  const etag = (await agent.get(kitchenUrl(r, id))).headers.etag ?? '"0"';
  return agent
    .post(`${kitchenUrl(r, id)}/transitions`)
    .set(browser)
    .set('If-Match', etag)
    .send({ to });
}

describe('pairing a kitchen tablet', () => {
  it('the owner gets a one-time link behind #; only its hash is stored; audited without the token', async () => {
    const r = await restaurant();
    const created = await createPairing(r);
    expect(created.status).toBe(201);
    const url = created.body.url as string;
    expect(url).toMatch(/^http.+\/pair#token=[A-Za-z0-9_-]{43}$/);
    const token = tokenOf(url);
    const minutes = (Date.parse(created.body.expiresAt as string) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(9);
    expect(minutes).toBeLessThanOrEqual(10.1);
    expect(created.body.device).toMatchObject({
      name: 'Kuhinja 1',
      station: 'KITCHEN',
      pairedAt: null,
    });
    const dump = JSON.stringify(
      (
        await t.db.owner.query(
          `SELECT p.*, d.* FROM device_pairings p JOIN venue_devices d ON d.id = p.device_id WHERE d.venue_id = $1`,
          [r.venue.venueId],
        )
      ).rows,
    );
    expect(dump).not.toContain(token);
    const audit = await t.db.owner.query<{ action: string; actor_type: string; after: unknown }>(
      `SELECT action, actor_type, after FROM audit_logs WHERE venue_id = $1 AND action LIKE 'device.%'`,
      [r.venue.venueId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ action: 'device.pairing_created', actor_type: 'STAFF' });
    expect(JSON.stringify(audit.rows)).not.toContain(token);
  });

  it('the manager may; a waiter, the kitchen and the platform may not; a café has nothing to pair', async () => {
    const r = await restaurant();
    expect((await createPairing(r, await signIn(t, r.venue.manager.email))).status).toBe(201);
    expect((await createPairing(r, await signIn(t, r.venue.waiter.email))).status).toBe(403);
    expect((await createPairing(r, await signIn(t, r.venue.kitchen.email))).status).toBe(403);
    expect((await createPairing(r, admin)).status).toBe(404);
    const cafe = await restaurant([]);
    const refused = await createPairing(cafe);
    expect([refused.status, refused.body.error?.details]).toEqual([
      409,
      { reason: 'feature_disabled', feature: 'kitchen_flow' },
    ]);
  });

  it('the tablet consumes the link once: an HttpOnly, SameSite=Lax cookie, its venue and station', async () => {
    const r = await restaurant();
    const created = await createPairing(r);
    const token = tokenOf(created.body.url as string);
    const tablet = t.request();
    const paired = await tablet.post(`${API}/devices/pair`).set(browser).send({ token });
    expect(paired.status).toBe(204);
    const cookie = (paired.headers['set-cookie'] as unknown as string[])[0] ?? '';
    expect(cookie).toMatch(/^tf_device=[A-Za-z0-9_-]{43};/);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/');
    const expires = Date.parse(/Expires=([^;]+)/.exec(cookie)?.[1] ?? '');
    expect((expires - Date.now()) / 86_400_000).toBeCloseTo(90, 0);
    const me = await tablet.get(`${API}/devices/me`);
    expect(me.body).toMatchObject({
      name: 'Kuhinja 1',
      station: 'KITCHEN',
      venueId: r.venue.venueId,
    });
    // Again: one answer for used, unknown and expired.
    const again = await t.request().post(`${API}/devices/pair`).set(browser).send({ token });
    expect(again.status).toBe(404);
    // The managers are told (A-204).
    const notices = await t.db.owner.query<{ user_id: string; kind: string }>(
      `SELECT user_id, kind FROM security_notifications WHERE kind = 'DEVICE_PAIRED' AND user_id = ANY($1::uuid[])`,
      [[r.venue.owner.id, r.venue.manager.id, r.venue.waiter.id]],
    );
    expect(notices.rows.map((row) => row.user_id).sort()).toEqual(
      [r.venue.owner.id, r.venue.manager.id].sort(),
    );
    const paired_ = await t.db.owner.query<{ actor_type: string; actor_device_id: string }>(
      `SELECT actor_type, actor_device_id FROM audit_logs WHERE action = 'device.paired' AND venue_id = $1`,
      [r.venue.venueId],
    );
    expect(paired_.rows).toEqual([
      { actor_type: 'DEVICE', actor_device_id: created.body.device.id as string },
    ]);
  });

  it('two scans at once: exactly one tablet is paired', async () => {
    const r = await restaurant();
    for (let round = 0; round < 5; round += 1) {
      const created = await createPairing(r, r.owner, `Kuhinja ${String(round)}`);
      const token = tokenOf(created.body.url as string);
      const answers = await Promise.all(
        [0, 1, 2].map(() => t.request().post(`${API}/devices/pair`).set(browser).send({ token })),
      );
      expect(answers.map((answer) => answer.status).sort()).toEqual([204, 404, 404]);
    }
  });

  it('a link older than 10 minutes pairs nothing', async () => {
    const r = await restaurant();
    const created = await createPairing(r);
    t.clock.advance(10 * 60_000 + 1000);
    const late = await t
      .request()
      .post(`${API}/devices/pair`)
      .set(browser)
      .send({ token: tokenOf(created.body.url as string) });
    expect(late.status).toBe(404);
  });
});

describe('what a paired tablet may do', () => {
  it("its station's kitchen lines and the kitchen's two steps, recorded as the device", async () => {
    const r = await restaurant();
    const { tablet, deviceId } = await pairedTablet(r);
    const order = await acceptedOrder(
      r,
      [
        { productId: r.venue.secondProductId, quantity: 1 },
        { productId: r.dishId, quantity: 1 },
      ],
      1220,
    );
    const list = await tablet.get(kitchenUrl(r));
    expect(list.status).toBe(200);
    expect(
      (
        list.body.items as {
          id: string;
          items: { productName: string }[];
          allowedTransitions: string[];
        }[]
      ).map((item) => [
        item.id,
        item.items.map((line) => line.productName),
        item.allowedTransitions,
      ]),
    ).toEqual([[order.id, ['Gulaš'], ['IN_PREPARATION']]]);
    expect((await step(tablet, r, order.id, 'IN_PREPARATION')).status).toBe(200);
    const ready = await step(tablet, r, order.id, 'READY');
    expect([ready.status, ready.body.order.status]).toEqual([200, 'READY']);
    // Serving is the waiter's: not even a valid request for the kitchen screen.
    expect((await step(tablet, r, order.id, 'DELIVERED')).status).toBe(422);
    const history = await t.db.owner.query<{
      to_status: string;
      actor_type: string;
      actor_device_id: string | null;
    }>(
      `SELECT to_status, actor_type, actor_device_id FROM order_status_history WHERE order_id = $1
        ORDER BY created_at, id`,
      [order.id],
    );
    expect(history.rows.slice(2)).toEqual([
      { to_status: 'IN_PREPARATION', actor_type: 'DEVICE', actor_device_id: deviceId },
      { to_status: 'READY', actor_type: 'DEVICE', actor_device_id: deviceId },
    ]);
    // The catch-up of its venue.
    expect((await tablet.get(`${API}/venues/${r.venue.venueId}/events`)).status).toBe(200);
  });

  it('nothing else: the board, the administration, a bar order, another venue', async () => {
    const r = await restaurant();
    const other = await restaurant();
    const { tablet } = await pairedTablet(r);
    const drinks = await acceptedOrder(
      r,
      [{ productId: r.venue.secondProductId, quantity: 1 }],
      320,
    );
    // The waiters' board and the order itself: staff routes.
    expect(
      (await tablet.get(`${API}/venues/${r.venue.venueId}/orders`).query({ board: 'true' })).status,
    ).toBe(401);
    expect((await tablet.get(drinks.url)).status).toBe(401);
    expect((await tablet.get(`${API}/venues/${r.venue.venueId}`)).status).toBe(401);
    expect((await tablet.get(`${API}/venues/${r.venue.venueId}/categories`)).status).toBe(401);
    expect((await tablet.get(`${API}/auth/me`)).status).toBe(401);
    // A bar order (drinks only) is not the kitchen's: as if it did not exist.
    expect((await tablet.get(kitchenUrl(r, drinks.id))).status).toBe(404);
    expect((await step(tablet, r, drinks.id, 'IN_PREPARATION')).status).toBe(404);
    // Another venue's kitchen.
    expect((await tablet.get(kitchenUrl(other))).status).toBe(404);
  });
});

describe('revoking a tablet', () => {
  it('the owner revokes: the next request is refused and its socket ends at once; the managers are told', async () => {
    const r = await restaurant();
    const { tablet, deviceId, cookie } = await pairedTablet(r);
    const opened = await connect(t, REALTIME.staffNamespace, {
      cookie: cookie.split(';')[0] ?? '',
      venueId: r.venue.venueId,
    });
    if (!opened.ok) throw new Error(`device socket refused: ${String(opened.code)}`);
    const socket = recorder(opened.socket);
    expect((await tablet.get(kitchenUrl(r))).status).toBe(200);

    const listed = await r.owner.get(devicesUrl(r));
    expect((listed.body.items as { id: string }[]).map((device) => device.id)).toEqual([deviceId]);
    const revoked = await r.owner
      .post(devicesUrl(r, `/${deviceId}/revoke`))
      .set(browser)
      .send({});
    expect(revoked.status).toBe(204);

    await eventually(() => socket.disconnects.length === 1, 3000, 'device socket ended');
    expect(socket.ended).toEqual([{ code: 'UNAUTHENTICATED' }]);
    expect((await tablet.get(kitchenUrl(r))).status).toBe(401);
    expect((await tablet.get(`${API}/devices/me`)).status).toBe(401);
    expect((await r.owner.get(devicesUrl(r))).body.items).toEqual([]);
    // Again: nothing changes.
    expect(
      (
        await r.owner
          .post(devicesUrl(r, `/${deviceId}/revoke`))
          .set(browser)
          .send({})
      ).status,
    ).toBe(204);
    const notices = await t.db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM security_notifications WHERE kind = 'DEVICE_REVOKED' AND user_id = ANY($1::uuid[])`,
      [[r.venue.owner.id, r.venue.manager.id]],
    );
    expect(notices.rows[0]?.n).toBe('2');
  });

  it('the platform lists and revokes (audited as PLATFORM)', async () => {
    const r = await restaurant();
    const { tablet, deviceId } = await pairedTablet(r);
    const listed = await admin.get(devicesUrl(r));
    expect(listed.status).toBe(200);
    expect(listed.body.items).toHaveLength(1);
    expect(
      (
        await admin
          .post(devicesUrl(r, `/${deviceId}/revoke`))
          .set(browser)
          .send({})
      ).status,
    ).toBe(204);
    expect((await tablet.get(kitchenUrl(r))).status).toBe(401);
    const audit = await t.db.owner.query<{ actor_type: string }>(
      `SELECT actor_type FROM audit_logs WHERE action = 'device.revoked' AND entity_id = $1`,
      [deviceId],
    );
    expect(audit.rows).toEqual([{ actor_type: 'PLATFORM' }]);
  });
});

describe('how long a session lasts', () => {
  it('14 days unseen end it; a tablet in use keeps going (up to 90 days)', async () => {
    const r = await restaurant();
    const idle = await pairedTablet(r);
    const busy = await pairedTablet(r);
    for (let day = 0; day < 15; day += 1) {
      t.clock.advance(86_400_000);
      expect((await busy.tablet.get(`${API}/devices/me`)).status).toBe(200);
    }
    const expired = await idle.tablet.get(`${API}/devices/me`);
    expect([expired.status, expired.body.error?.code]).toEqual([401, 'SESSION_EXPIRED']);
    for (let day = 15; day < 91; day += 7) {
      t.clock.advance(7 * 86_400_000);
      await busy.tablet.get(`${API}/devices/me`);
    }
    expect((await busy.tablet.get(`${API}/devices/me`)).status).toBe(401);
  });
});
