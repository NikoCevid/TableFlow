import { uuidv7 } from '@tableflow/shared';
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
 * A-205 phase 2c: stations. A category is prepared at the BAR or in the
 * KITCHEN, a product may override it; set only while the venue has
 * `stations` on. An order line keeps where it was prepared: a café order is
 * all BAR; a kitchen order without stations all KITCHEN; with stations, the
 * product's, else its category's, and a drinks-only order is a café order.
 * Staff see a line's station on a kitchen order only, so a café's views are
 * A-182's. The catalogue suggests a station; an import and a menu copy carry it.
 */

let t: TestApp;
let admin: supertest.Agent;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({
    database: 'stations',
    env: { GUEST_OPEN_ORDERS_PER_SESSION_MAX: '50', GUEST_OPEN_ORDERS_PER_TABLE_MAX: '500' },
  });
  const user = await createUser(t, 'stanice@example.test', 'Platform', { platformAdmin: true });
  admin = await signIn(t, user.email);
});

afterAll(async () => {
  await t.close();
});

type Features = readonly ('kitchen_flow' | 'stations')[];

async function venue(features: Features): Promise<VenueWithUsers> {
  counter += 1;
  const v = await createVenue(t, `Stanice${String(counter)}`);
  for (const feature of features) {
    await t.db.owner.query('INSERT INTO venue_features (venue_id, feature) VALUES ($1, $2)', [
      v.venueId,
      feature,
    ]);
  }
  return v;
}

const url = (v: VenueWithUsers, path: string) => `${API}/venues/${v.venueId}/${path}`;

async function patch(agent: supertest.Agent, v: VenueWithUsers, path: string, body: object) {
  const etag = (await agent.get(url(v, path))).headers.etag ?? '"0"';
  return agent.patch(url(v, path)).set(browser).set('If-Match', etag).send(body);
}

/** A second category, "Jela", with one dish (Gulaš, 900). */
async function addDish(v: VenueWithUsers, station?: 'BAR' | 'KITCHEN') {
  const categoryId = uuidv7();
  const productId = uuidv7();
  await t.db.owner.query(
    `INSERT INTO categories (id, venue_id, name_i18n, station) VALUES ($1, $2, '{"hr":"Jela"}', $3)`,
    [categoryId, v.venueId, station ?? 'BAR'],
  );
  await t.db.owner.query(
    `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross)
     VALUES ($1, $2, $3, '{"hr":"Gulaš"}', 900)`,
    [productId, v.venueId, categoryId],
  );
  return { categoryId, productId };
}

/** An order of the given products (one each); its flow and its lines' stations as stored and as staff see them. */
async function order(v: VenueWithUsers, products: readonly { id: string; price: number }[]) {
  const owner = await signIn(t, v.owner.email);
  const guest = await seatGuest(t, owner, v.venueId);
  const placed = await placeOrder(guest.agent, {
    items: products.map((product) => ({ productId: product.id, quantity: 1 })),
    expectedTotal: products.reduce((sum, product) => sum + product.price, 0),
  });
  expect(placed.status, JSON.stringify(placed.body)).toBe(201);
  const id = placed.body.id as string;
  const stored = await t.db.owner.query<{ station: string }>(
    'SELECT station FROM order_items WHERE order_id = $1 ORDER BY position',
    [id],
  );
  const staff = (await owner.get(url(v, `orders/${id}`))).body as {
    flow: string;
    items: Record<string, unknown>[];
  };
  const guestView = (await guest.agent.get(`${API}/guest/orders/${id}`)).body as {
    items: Record<string, unknown>[];
  };
  return {
    flow: staff.flow,
    stored: stored.rows.map((row) => row.station),
    shown: staff.items.map((item) => item.station ?? '-'),
    guestSeesStation: guestView.items.some((item) => 'station' in item),
  };
}

describe('where an order line is prepared', () => {
  it('a café: every line at the bar, no station in any view (A-182)', async () => {
    const v = await venue([]);
    const dish = await addDish(v, 'KITCHEN');
    expect(
      await order(v, [
        { id: v.secondProductId, price: 320 },
        { id: dish.productId, price: 900 },
      ]),
    ).toEqual({
      flow: 'simple',
      stored: ['BAR', 'BAR'],
      shown: ['-', '-'],
      guestSeesStation: false,
    });
  });

  it('the kitchen flow without stations: everything to the kitchen', async () => {
    const v = await venue(['kitchen_flow']);
    const dish = await addDish(v);
    expect(
      await order(v, [
        { id: v.secondProductId, price: 320 },
        { id: dish.productId, price: 900 },
      ]),
    ).toEqual({
      flow: 'kitchen',
      stored: ['KITCHEN', 'KITCHEN'],
      shown: ['KITCHEN', 'KITCHEN'],
      guestSeesStation: false,
    });
  });

  it('with stations: the product, else its category; drinks only is a café order', async () => {
    const v = await venue(['kitchen_flow', 'stations']);
    const dish = await addDish(v, 'KITCHEN');
    const coffee = { id: v.secondProductId, price: 320 };
    const goulash = { id: dish.productId, price: 900 };
    expect(await order(v, [coffee, goulash])).toEqual({
      flow: 'kitchen',
      stored: ['BAR', 'KITCHEN'],
      shown: ['BAR', 'KITCHEN'],
      guestSeesStation: false,
    });
    expect(await order(v, [coffee])).toEqual({
      flow: 'simple',
      stored: ['BAR'],
      shown: ['-'],
      guestSeesStation: false,
    });
    // A product's own station wins over its category's.
    await t.db.owner.query("UPDATE products SET station = 'KITCHEN' WHERE id = $1", [coffee.id]);
    await t.db.owner.query("UPDATE products SET station = 'BAR' WHERE id = $1", [goulash.id]);
    expect(await order(v, [coffee, goulash])).toEqual({
      flow: 'kitchen',
      stored: ['KITCHEN', 'BAR'],
      shown: ['KITCHEN', 'BAR'],
      guestSeesStation: false,
    });
  });

  it('a line keeps its station when the menu changes afterwards', async () => {
    const v = await venue(['kitchen_flow', 'stations']);
    const dish = await addDish(v, 'KITCHEN');
    const owner = await signIn(t, v.owner.email);
    const guest = await seatGuest(t, owner, v.venueId);
    const placed = await placeOrder(guest.agent, {
      items: [{ productId: dish.productId, quantity: 1 }],
      expectedTotal: 900,
    });
    expect(placed.status).toBe(201);
    await t.db.owner.query("UPDATE categories SET station = 'BAR' WHERE id = $1", [
      dish.categoryId,
    ]);
    const shown = (await owner.get(url(v, `orders/${placed.body.id as string}`))).body as {
      flow: string;
      items: { station: string }[];
    };
    expect([shown.flow, shown.items[0]?.station]).toEqual(['kitchen', 'KITCHEN']);
  });
});

describe('setting a station in the menu', () => {
  it('a café neither sets one (409 feature_disabled) nor has its menu changed', async () => {
    const v = await venue(['kitchen_flow']);
    const owner = await signIn(t, v.owner.email);
    const category = await patch(owner, v, `categories/${v.categoryId}`, { station: 'KITCHEN' });
    expect([category.status, category.body.error?.details]).toEqual([
      409,
      { reason: 'feature_disabled', feature: 'stations' },
    ]);
    const product = await patch(owner, v, `products/${v.productId}`, { station: 'KITCHEN' });
    expect(product.status).toBe(409);
    const created = await owner
      .post(url(v, 'categories'))
      .set(browser)
      .send({ name: { hr: 'Jela' }, station: 'KITCHEN' });
    expect(created.status).toBe(409);
    // What it reads: BAR, and no product overrides it.
    expect((await owner.get(url(v, `categories/${v.categoryId}`))).body.station).toBe('BAR');
    expect((await owner.get(url(v, `products/${v.productId}`))).body.station).toBeNull();
    // Renaming without a station works as before.
    const renamed = await patch(owner, v, `categories/${v.categoryId}`, { name: { hr: 'Kave' } });
    expect(renamed.status).toBe(200);
  });

  it('with stations on: the owner sets a category and a product, audited; nonsense is refused', async () => {
    const v = await venue(['kitchen_flow', 'stations']);
    const owner = await signIn(t, v.owner.email);
    const category = await patch(owner, v, `categories/${v.categoryId}`, { station: 'KITCHEN' });
    expect([category.status, category.body.station]).toEqual([200, 'KITCHEN']);
    const product = await patch(owner, v, `products/${v.productId}`, { station: 'BAR' });
    expect([product.status, product.body.station]).toEqual([200, 'BAR']);
    const back = await patch(owner, v, `products/${v.productId}`, { station: null });
    expect([back.status, back.body.station]).toEqual([200, null]);
    const created = await owner
      .post(url(v, 'categories'))
      .set(browser)
      .send({ name: { hr: 'Juhe' }, station: 'KITCHEN' });
    expect([created.status, created.body.station]).toEqual([201, 'KITCHEN']);
    const bad = await patch(owner, v, `categories/${v.categoryId}`, { station: 'GRILL' });
    expect(bad.status).toBe(422);

    const audits = await t.db.owner.query<{ action: string; before: unknown; after: unknown }>(
      `SELECT action, before, after FROM audit_logs
        WHERE venue_id = $1 AND action IN ('category.updated', 'product.updated', 'category.created')
        ORDER BY created_at, id`,
      [v.venueId],
    );
    expect(audits.rows).toEqual([
      { action: 'category.updated', before: { station: 'BAR' }, after: { station: 'KITCHEN' } },
      { action: 'product.updated', before: { station: null }, after: { station: 'BAR' } },
      { action: 'product.updated', before: { station: 'BAR' }, after: { station: null } },
      {
        action: 'category.created',
        before: null,
        after: { name: { hr: 'Juhe' }, sortOrder: 0, active: true, station: 'KITCHEN' },
      },
    ]);
  });

  it('a waiter still cannot edit the menu', async () => {
    const v = await venue(['kitchen_flow', 'stations']);
    const waiter = await signIn(t, v.waiter.email);
    const response = await patch(waiter, v, `categories/${v.categoryId}`, { station: 'KITCHEN' });
    expect(response.status).toBe(403);
  });
});

describe('the catalogue suggests a station; an import and a copy carry it', () => {
  it('a catalogue category with KITCHEN makes a KITCHEN category in the venue', async () => {
    const categoryId = uuidv7();
    const created = await admin
      .post(`${API}/platform/catalog/categories`)
      .set(browser)
      .send({ id: categoryId, name: { hr: 'Glavna jela' }, station: 'KITCHEN' });
    expect([created.status, created.body.station]).toEqual([201, 'KITCHEN']);
    const item = await admin
      .post(`${API}/platform/catalog/items`)
      .set(browser)
      .send({ id: uuidv7(), categoryId, name: { hr: 'Ćevapi' } });
    expect(item.status).toBe(201);

    const v = await venue([]);
    const imported = await admin
      .post(`${API}/platform/venues/${v.venueId}/menu/catalog-import`)
      .set(browser)
      .set('Idempotency-Key', uuidv7())
      .send({ items: [{ catalogItemId: item.body.id as string }] });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    const rows = await t.db.owner.query<{ station: string }>(
      `SELECT station FROM categories WHERE venue_id = $1 AND name_i18n->>'hr' = 'Glavna jela'`,
      [v.venueId],
    );
    expect(rows.rows).toEqual([{ station: 'KITCHEN' }]);

    // Changing the suggestion: audited; the venue's own category is its own.
    const etag = (await admin.get(`${API}/platform/catalog`)).body.categories.find(
      (entry: { id: string }) => entry.id === categoryId,
    ).version as number;
    const changed = await admin
      .patch(`${API}/platform/catalog/categories/${categoryId}`)
      .set(browser)
      .set('If-Match', `"${String(etag)}"`)
      .send({ station: 'BAR' });
    expect([changed.status, changed.body.station]).toEqual([200, 'BAR']);
    const again = await t.db.owner.query<{ station: string }>(
      `SELECT station FROM categories WHERE venue_id = $1 AND name_i18n->>'hr' = 'Glavna jela'`,
      [v.venueId],
    );
    expect(again.rows).toEqual([{ station: 'KITCHEN' }]);
  });

  it("a menu copy keeps every category's and product's station", async () => {
    const source = await venue(['kitchen_flow', 'stations']);
    const dish = await addDish(source, 'KITCHEN');
    await t.db.owner.query("UPDATE products SET station = 'BAR' WHERE id = $1", [dish.productId]);
    // A venue the platform has just opened: its menu is empty.
    const opened = await admin
      .post(`${API}/platform/venues`)
      .set(browser)
      .send({ name: 'Kopija', ownerEmail: 'kopija@example.test' });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const target = { venueId: opened.body.id as string };
    const copied = await admin
      .post(`${API}/platform/venues/${target.venueId}/menu/copy`)
      .set(browser)
      .send({ fromVenueId: source.venueId, withPrices: true, withImages: false });
    expect(copied.status, JSON.stringify(copied.body)).toBe(201);
    const stations = await t.db.owner.query<{ category: string; product: string | null }>(
      `SELECT c.station AS category, p.station AS product
         FROM products p JOIN categories c ON c.id = p.category_id
        WHERE p.venue_id = $1 AND p.deleted_at IS NULL
        ORDER BY c.name_i18n->>'hr', p.name_i18n->>'hr'`,
      [target.venueId],
    );
    expect(stations.rows).toEqual([
      { category: 'KITCHEN', product: 'BAR' },
      { category: 'BAR', product: null },
      { category: 'BAR', product: null },
    ]);
  });
});
