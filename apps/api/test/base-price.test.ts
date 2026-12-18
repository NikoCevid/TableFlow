import { calendarDay, uuidv7 } from '@tableflow/shared';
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
 * A-225: the base price of a product and the venue's reference date. Who may
 * change them, what fills itself in, what never moves, and what a guest gets.
 */

const ZONE = 'Europe/Zagreb';
const REFERENCE = '2026-09-10';
const DAY_MS = 86_400_000;

let t: TestApp;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({ database: 'base_price_api' });
});

afterAll(async () => {
  await t.close();
});

type Agent = supertest.Agent;
interface Product {
  readonly id: string;
  readonly priceGross: number;
  readonly basePriceGross: number | null;
  readonly basePriceDate: string | null;
  readonly version: number;
}

interface Scene {
  readonly venue: VenueWithUsers;
  readonly owner: Agent;
  readonly waiter: Agent;
  readonly admin: Agent;
  readonly url: (path: string) => string;
  readonly read: (id: string) => Promise<Product>;
  /** PUT …/products/:id/base-price with a fresh ETag, unless one is given. */
  readonly base: (agent: Agent, body: object, id?: string, etag?: string) => Promise<Response>;
  readonly price: (agent: Agent, priceGross: number, id: string) => Promise<Response>;
  readonly date: (agent: Agent, day: string, etag?: string) => Promise<Response>;
  readonly create: (body: object) => Promise<Response>;
}
type Response = supertest.Response;

async function scene(): Promise<Scene> {
  counter += 1;
  const venue = await createVenue(t, `Base${String(counter)}`);
  const owner = await signIn(t, venue.owner.email);
  const waiter = await signIn(t, venue.waiter.email);
  const admin = await signIn(t, venue.platform.email);
  const root = `${API}/venues/${venue.venueId}`;
  const url = (path: string) => (path === '' ? root : `${root}/${path}`);
  const etagOf = async (path: string) => (await admin.get(url(path))).headers.etag ?? '"0"';
  return {
    venue,
    owner,
    waiter,
    admin,
    url,
    read: async (id) => (await owner.get(url(`products/${id}`))).body as Product,
    base: async (agent, body, id = venue.productId, etag) =>
      agent
        .put(url(`products/${id}/base-price`))
        .set(browser)
        .set('If-Match', etag ?? (await etagOf(`products/${id}`)))
        .send(body),
    price: async (agent, priceGross, id) =>
      agent
        .put(url(`products/${id}/price`))
        .set(browser)
        .set('If-Match', await etagOf(`products/${id}`))
        .send({ priceGross }),
    date: async (agent, day, etag) =>
      agent
        .put(url('base-price-date'))
        .set(browser)
        .set('If-Match', etag ?? (await etagOf('')))
        .send({ basePriceReferenceDate: day }),
    create: (body) =>
      admin
        .post(url('products'))
        .set(browser)
        .send({
          categoryId: venue.categoryId,
          name: { hr: `Novo ${String(counter)}` },
          priceGross: 290,
          ...body,
        }),
  };
}

const today = () => calendarDay(t.clock.now(), ZONE);
const tomorrow = () => calendarDay(new Date(t.clock.now().getTime() + DAY_MS), ZONE);
const issues = (response: Response) =>
  (response.body as { error: { details: { issues: { path: string; message: string }[] } } }).error
    .details.issues;

const auditOf = async (entityId: string, action: string) =>
  (
    await t.db.owner.query<{ actor_type: string; before: unknown; after: unknown }>(
      `SELECT actor_type, before, after FROM audit_logs
        WHERE entity_id = $1 AND action = $2 ORDER BY created_at, id`,
      [entityId, action],
    )
  ).rows;

/** Guest products by id, with the answer's ETag. */
async function guestMenu(agent: Agent) {
  const response = await agent.get(`${API}/guest/menu`);
  expect(response.status).toBe(200);
  const products = (response.body as { categories: { products: Product[] }[] }).categories.flatMap(
    (category) => category.products,
  );
  return { etag: response.headers.etag ?? '', products: new Map(products.map((p) => [p.id, p])) };
}

describe('PUT …/products/:productId/base-price: who may', () => {
  it('the owner and the platform; each change is audited and told to the guests', async () => {
    const s = await scene();
    const id = s.venue.productId;
    const first = await s.base(s.owner, { basePriceGross: 270, basePriceDate: REFERENCE });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ basePriceGross: 270, basePriceDate: REFERENCE, version: 1 });
    expect(first.headers.etag).toBe('"1"');
    const second = await s.base(s.admin, { basePriceGross: 280 });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ basePriceGross: 280, basePriceDate: REFERENCE });

    const subject = { name: { hr: 'Espresso', en: 'Espresso' } };
    expect(await auditOf(id, 'product.base_price_changed')).toEqual([
      {
        actor_type: 'STAFF',
        before: { basePriceGross: null, basePriceDate: null },
        after: { basePriceGross: 270, basePriceDate: REFERENCE, subject },
      },
      {
        actor_type: 'PLATFORM',
        before: { basePriceGross: 270, basePriceDate: REFERENCE },
        after: { basePriceGross: 280, basePriceDate: REFERENCE, subject },
      },
    ]);
    const events = await t.db.owner.query<{ type: string; payload: unknown }>(
      'SELECT type, payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY seq',
      [id],
    );
    expect(events.rows).toEqual([
      { type: 'menu.changed', payload: { version: 1 } },
      { type: 'menu.changed', payload: { version: 2 } },
    ]);
  });

  it('not a waiter (403), not a stranger (404), not for a product of another venue (404)', async () => {
    const s = await scene();
    const other = await scene();
    const body = { basePriceGross: 1, basePriceDate: REFERENCE };
    expect((await s.base(s.waiter, body)).status).toBe(403);
    expect((await s.base(other.owner, body)).status).toBe(404);
    expect((await s.base(other.waiter, body)).status).toBe(404);
    expect((await s.base(s.owner, body, other.venue.productId, '"0"')).status).toBe(404);
    expect((await s.base(s.owner, body, uuidv7(), '"0"')).status).toBe(404);
    const anonymous = await t
      .request()
      .put(s.url(`products/${s.venue.productId}/base-price`))
      .set(browser)
      .set('If-Match', '"0"')
      .send(body);
    expect(anonymous.status).toBe(401);
    for (const product of [
      await s.read(s.venue.productId),
      await other.read(other.venue.productId),
    ])
      expect(product).toMatchObject({ basePriceGross: null, version: 0 });
  });

  it('the owner still changes nothing else of a product', async () => {
    const s = await scene();
    const patched = await s.owner
      .patch(s.url(`products/${s.venue.productId}`))
      .set(browser)
      .set('If-Match', '"0"')
      .send({ basePriceGross: 100, basePriceDate: REFERENCE });
    expect(patched.status).toBe(403);
    const extra = await s.base(s.owner, {
      basePriceGross: 100,
      basePriceDate: REFERENCE,
      priceGross: 1,
    });
    expect(extra.status).toBe(422);
  });
});

describe('what is accepted', () => {
  it('without a date: the venue’s reference date, or the date the product already has', async () => {
    const s = await scene();
    expect((await s.date(s.owner, '2025-05-02')).status).toBe(200);
    expect((await s.base(s.owner, { basePriceGross: 250 })).body).toMatchObject({
      basePriceDate: '2025-05-02',
    });
    await s.base(s.owner, { basePriceGross: 250, basePriceDate: '2026-11-20' });
    expect((await s.base(s.owner, { basePriceGross: 260 })).body).toMatchObject({
      basePriceGross: 260,
      basePriceDate: '2026-11-20',
    });
  });

  it('today, never tomorrow: in the venue’s time zone', async () => {
    const s = await scene();
    expect((await s.base(s.owner, { basePriceGross: 250, basePriceDate: today() })).status).toBe(
      200,
    );
    const future = await s.base(s.owner, { basePriceGross: 250, basePriceDate: tomorrow() });
    expect(future.status).toBe(422);
    expect(issues(future)).toEqual([{ path: 'basePriceDate', message: 'in_future' }]);
    const patched = await s.admin
      .patch(s.url(`products/${s.venue.productId}`))
      .set(browser)
      .set('If-Match', '"1"')
      .send({ basePriceDate: tomorrow() });
    expect(patched.status).toBe(422);
    const created = await s.create({ basePriceGross: 250, basePriceDate: tomorrow() });
    expect(created.status).toBe(422);
  });

  it.each([
    ['a decimal', { basePriceGross: 2.8 }],
    ['text', { basePriceGross: '280' }],
    ['a negative price', { basePriceGross: -1 }],
    ['a price over the maximum', { basePriceGross: 100_000_001 }],
    ['a day that does not exist', { basePriceGross: 280, basePriceDate: '2026-02-30' }],
    ['a date without its price', { basePriceGross: null, basePriceDate: REFERENCE }],
    ['a price with no date on purpose', { basePriceGross: 280, basePriceDate: null }],
    ['nothing', {}],
  ])('refuses %s', async (_label, body) => {
    const s = await scene();
    expect((await s.base(s.owner, body)).status).toBe(422);
    expect(await s.read(s.venue.productId)).toMatchObject({ basePriceGross: null, version: 0 });
  });

  it('null removes both; the same again changes nothing and writes nothing', async () => {
    const s = await scene();
    const id = s.venue.productId;
    await s.base(s.owner, { basePriceGross: 280, basePriceDate: REFERENCE });
    const again = await s.base(s.owner, { basePriceGross: 280, basePriceDate: REFERENCE });
    expect(again.body).toMatchObject({ version: 1 });
    const removed = await s.base(s.owner, { basePriceGross: null });
    expect(removed.body).toMatchObject({ basePriceGross: null, basePriceDate: null, version: 2 });
    expect(await auditOf(id, 'product.base_price_changed')).toHaveLength(2);
  });

  it('needs If-Match, and a stale one changes nothing', async () => {
    const s = await scene();
    const id = s.venue.productId;
    const missing = await s.owner
      .put(s.url(`products/${id}/base-price`))
      .set(browser)
      .send({ basePriceGross: 280 });
    expect(missing.status).toBe(422);
    expect((await s.price(s.owner, 260, id)).status).toBe(200);
    const stale = await s.base(s.owner, { basePriceGross: 280 }, id, '"0"');
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    expect(await s.read(id)).toMatchObject({ basePriceGross: null, version: 1 });
  });
});

describe('what fills itself in', () => {
  it('a product introduced after the reference date: its price, today', async () => {
    const s = await scene();
    const created = await s.create({});
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      priceGross: 290,
      basePriceGross: 290,
      basePriceDate: today(),
    });
    expect((await auditOf(created.body.id, 'product.created'))[0]?.after).toMatchObject({
      basePriceGross: 290,
      basePriceDate: today(),
    });
  });

  it('a base price given with the new product is kept as given', async () => {
    const s = await scene();
    expect((await s.create({ basePriceGross: 270 })).body).toMatchObject({
      basePriceGross: 270,
      basePriceDate: REFERENCE,
    });
    expect((await s.create({ basePriceGross: null })).body).toMatchObject({
      basePriceGross: null,
      basePriceDate: null,
    });
  });

  it('on the reference date itself too: its price, that day (A-225 B)', async () => {
    const s = await scene();
    expect((await s.date(s.owner, today())).status).toBe(200);
    const made = await s.create({});
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ basePriceDate: today() });
    expect((made.body as { basePriceGross: unknown }).basePriceGross).toEqual(
      (made.body as { priceGross: unknown }).priceGross,
    );
  });

  it('from the catalogue: never 0,00 €; with the first price, once', async () => {
    const s = await scene();
    const categoryId = uuidv7();
    const itemId = uuidv7();
    const catalog = `${API}/platform/catalog`;
    const name = { hr: `Katalog ${String(counter)}` };
    expect(
      (await s.admin.post(`${catalog}/categories`).set(browser).send({ id: categoryId, name }))
        .status,
    ).toBe(201);
    expect(
      (await s.admin.post(`${catalog}/items`).set(browser).send({ id: itemId, categoryId, name }))
        .status,
    ).toBe(201);
    const imported = await s.admin
      .post(`${API}/platform/venues/${s.venue.venueId}/menu/catalog-import`)
      .set(browser)
      .set('Idempotency-Key', uuidv7())
      .send({ items: [{ catalogItemId: itemId }] });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    const id = (imported.body as { products: string[] }).products[0] ?? '';
    // Not priced yet: the warning counts it.
    expect(await s.read(id)).toMatchObject({ priceGross: 0, basePriceGross: null });

    expect((await s.price(s.owner, 250, id)).body).toMatchObject({
      priceGross: 250,
      basePriceGross: 250,
      basePriceDate: today(),
    });
    expect(await auditOf(id, 'product.base_price_changed')).toHaveLength(1);
    // From now on the price moves alone.
    expect((await s.price(s.owner, 300, id)).body).toMatchObject({
      priceGross: 300,
      basePriceGross: 250,
    });
    expect((await s.price(s.owner, 0, id)).body).toMatchObject({ basePriceGross: 250 });
    expect((await s.price(s.owner, 310, id)).body).toMatchObject({ basePriceGross: 250 });
  });

  it('the first price given in the platform’s editor does the same', async () => {
    const s = await scene();
    const id = (await s.create({ priceGross: 0 })).body.id as string;
    expect(await s.read(id)).toMatchObject({ basePriceGross: null });
    const patched = await s.admin
      .patch(s.url(`products/${id}`))
      .set(browser)
      .set('If-Match', '"0"')
      .send({ priceGross: 240 });
    expect(patched.body).toMatchObject({ basePriceGross: 240, basePriceDate: today(), version: 1 });
  });

  it('a product older than the reference date gets nothing with its first price', async () => {
    const s = await scene();
    await t.db.owner.query(
      `UPDATE products SET price_gross = 0, created_at = '2026-09-01T10:00:00Z' WHERE id = $1`,
      [s.venue.productId],
    );
    expect((await s.price(s.owner, 250, s.venue.productId)).body).toMatchObject({
      priceGross: 250,
      basePriceGross: null,
    });
  });

  it('a copied menu brings no base price of the other venue', async () => {
    const source = await scene();
    await source.base(source.owner, { basePriceGross: 111, basePriceDate: REFERENCE });
    const target = uuidv7();
    const made = await source.admin
      .post(`${API}/platform/venues`)
      .set(browser)
      .send({ id: target, name: 'Kopija', ownerEmail: `kopija-${String(counter)}@example.test` });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const copied = await source.admin
      .post(`${API}/platform/venues/${target}/menu/copy`)
      .set(browser)
      .send({ fromVenueId: source.venue.venueId, withPrices: true, withImages: false });
    expect([200, 201]).toContain(copied.status);
    const products = (await source.admin.get(`${API}/venues/${target}/products`)).body as Product[];
    expect(products.length).toBeGreaterThan(0);
    for (const product of products) {
      expect(product).toMatchObject({
        basePriceGross: product.priceGross,
        basePriceDate: today(),
      });
    }
  });
});

describe('what never moves', () => {
  it('a change of the price leaves the base price, by the owner and by the platform', async () => {
    const s = await scene();
    const id = s.venue.productId;
    const kept = { basePriceGross: 200, basePriceDate: REFERENCE };
    await s.base(s.owner, kept);
    expect((await s.price(s.owner, 999, id)).body).toMatchObject({ priceGross: 999, ...kept });
    const patched = await s.admin
      .patch(s.url(`products/${id}`))
      .set(browser)
      .set('If-Match', '"2"')
      .send({ priceGross: 150, name: { hr: 'Drugo ime' } });
    expect(patched.body).toMatchObject({ priceGross: 150, ...kept, version: 3 });
    // Nor does a product without one get it: it was priced already.
    expect((await s.price(s.owner, 500, s.venue.secondProductId)).body).toMatchObject({
      basePriceGross: null,
    });
    expect(await auditOf(id, 'product.base_price_changed')).toHaveLength(1);
  });

  it('a new reference date rewrites no product', async () => {
    const s = await scene();
    await s.base(s.owner, { basePriceGross: 200, basePriceDate: REFERENCE });
    const rows = async () =>
      (
        await t.db.owner.query(
          `SELECT id, base_price_gross, base_price_date::text, version, updated_at FROM products
            WHERE venue_id = $1 ORDER BY id`,
          [s.venue.venueId],
        )
      ).rows;
    const before = await rows();
    expect((await s.date(s.owner, '2025-05-02')).status).toBe(200);
    expect(await rows()).toEqual(before);
  });
});

describe('PUT /venues/:venueId/base-price-date', () => {
  it('the owner and the platform, with If-Match, audited; the venue and the menu answer it', async () => {
    const s = await scene();
    const changed = await s.date(s.owner, '2025-05-02');
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({ basePriceReferenceDate: '2025-05-02', version: 1 });
    expect((await s.owner.get(s.url('menu'))).body.basePriceReferenceDate).toBe('2025-05-02');
    expect((await s.date(s.admin, '2026-01-01')).body).toMatchObject({ version: 2 });
    // The same again writes nothing.
    expect((await s.date(s.admin, '2026-01-01')).body).toMatchObject({ version: 2 });
    expect(await auditOf(s.venue.venueId, 'venue.base_price_date_changed')).toEqual([
      {
        actor_type: 'STAFF',
        before: { basePriceReferenceDate: REFERENCE },
        after: { basePriceReferenceDate: '2025-05-02' },
      },
      {
        actor_type: 'PLATFORM',
        before: { basePriceReferenceDate: '2025-05-02' },
        after: { basePriceReferenceDate: '2026-01-01' },
      },
    ]);
  });

  it('not a waiter (403), not a stranger (404), not the future, not with an old version', async () => {
    const s = await scene();
    const other = await scene();
    expect((await s.date(s.waiter, '2025-05-02')).status).toBe(403);
    expect((await s.date(other.owner, '2025-05-02')).status).toBe(404);
    const future = await s.date(s.owner, tomorrow());
    expect(future.status).toBe(422);
    expect(issues(future)).toEqual([{ path: 'basePriceReferenceDate', message: 'in_future' }]);
    expect((await s.date(s.owner, '2025-05-02', '"7"')).status).toBe(409);
    expect((await s.owner.get(s.url(''))).body).toMatchObject({
      basePriceReferenceDate: REFERENCE,
      version: 0,
    });
  });

  it('is not part of the settings: the owner changes none of those', async () => {
    const s = await scene();
    const patch = (agent: Agent) =>
      agent
        .patch(s.url(''))
        .set(browser)
        .set('If-Match', '"0"')
        .send({ basePriceReferenceDate: '2025-05-02' });
    expect((await patch(s.owner)).status).toBe(403);
    expect((await patch(s.admin)).status).toBe(422);
  });
});

describe('the log', () => {
  it('both changes are under "Važno"', async () => {
    const s = await scene();
    await s.base(s.owner, { basePriceGross: 280, basePriceDate: REFERENCE });
    await s.date(s.owner, '2025-05-02');
    const page = await s.owner.get(s.url('audit')).query({ scope: 'important' });
    expect(
      (page.body as { items: { action: string }[] }).items.map((entry) => entry.action),
    ).toEqual(
      expect.arrayContaining(['product.base_price_changed', 'venue.base_price_date_changed']),
    );
  });
});

describe('the guest', () => {
  it('the menu has it, and a change of it is a new menu (ETag)', async () => {
    const s = await scene();
    const guest = await seatGuest(t, s.venue.venueId);
    const before = await guestMenu(guest.agent);
    expect(before.products.get(s.venue.productId)).toMatchObject({
      basePriceGross: null,
      basePriceDate: null,
    });
    const revalidate = (etag: string) =>
      guest.agent.get(`${API}/guest/menu`).set('If-None-Match', etag);
    expect((await revalidate(before.etag)).status).toBe(304);

    await s.base(s.owner, { basePriceGross: 280, basePriceDate: REFERENCE });
    expect((await revalidate(before.etag)).status).toBe(200);
    const after = await guestMenu(guest.agent);
    expect(after.products.get(s.venue.productId)).toMatchObject({
      basePriceGross: 280,
      basePriceDate: REFERENCE,
    });
    expect((await revalidate(after.etag)).status).toBe(304);
  });

  it('an order knows nothing of it: not the guest, not the staff, not the stored lines', async () => {
    const s = await scene();
    await s.base(s.owner, { basePriceGross: 281, basePriceDate: REFERENCE });
    const guest = await seatGuest(t, s.venue.venueId);
    const price = (await s.read(s.venue.productId)).priceGross;
    const order = await placeOrder(guest.agent, {
      items: [{ productId: s.venue.productId, quantity: 1 }],
      expectedTotal: price,
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    const id = (order.body as { id: string }).id;
    const seen = await guest.agent.get(`${API}/guest/orders/${id}`);
    const board = await s.owner.get(s.url(`orders/${id}`));
    const stored = await t.db.owner.query(
      'SELECT to_jsonb(i) AS line FROM order_items i WHERE order_id = $1',
      [id],
    );
    for (const answer of [order.body, seen.body, board.body, stored.rows]) {
      expect(JSON.stringify(answer)).not.toMatch(/base.?price/i);
    }
    expect(seen.body.totalGross).toBe(price);
  });
});
