import { uuidv7 } from '@tableflow/shared';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MenuService } from '../src/modules/menu/menu.service.ts';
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
  setupAgent,
  signIn,
} from './support/harness.ts';

let t: TestApp;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({ database: 'product_availability' });
});

afterAll(async () => {
  await t.close();
});

interface Scene {
  readonly venue: VenueWithUsers;
  readonly owner: supertest.Agent;
  readonly waiter: supertest.Agent;
  readonly guest: SeatedGuest;
  readonly url: string;
  readonly set: (agent: supertest.Agent, body: object) => supertest.Test;
}

async function scene(): Promise<Scene> {
  counter += 1;
  const venue = await createVenue(t, `Offer${String(counter)}`);
  const owner = await signIn(t, venue.owner.email);
  const waiter = await signIn(t, venue.waiter.email);
  const guest = await seatGuest(t, venue.venueId);
  const url = `${API}/venues/${venue.venueId}/products/${venue.secondProductId}`;
  return {
    venue,
    owner,
    waiter,
    guest,
    url,
    set: (agent, body) => agent.patch(`${url}/availability`).set(browser).send(body),
  };
}

const row = async (id: string) =>
  (
    await t.db.owner.query<{ available: boolean; version: number; price_gross: number }>(
      'SELECT available, version, price_gross FROM products WHERE id = $1',
      [id],
    )
  ).rows[0];

const auditOf = async (id: string) =>
  (
    await t.db.owner.query<{
      action: string;
      actor_type: string;
      actor_user_id: string;
      before: unknown;
      after: unknown;
    }>(
      `SELECT action, actor_type, actor_user_id, before, after FROM audit_logs
        WHERE entity_id = $1 AND action = 'product.availability_changed' ORDER BY created_at, id`,
      [id],
    )
  ).rows;

const eventsOf = async (id: string) =>
  (
    await t.db.owner.query<{ type: string; aggregate_type: string; payload: unknown }>(
      `SELECT type, aggregate_type, payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY seq`,
      [id],
    )
  ).rows;

const guestProduct = async (s: Scene) => {
  const menu = await s.guest.agent.get(`${API}/guest/menu`);
  const products = (
    menu.body.categories as { products: { id: string; available: boolean }[] }[]
  ).flatMap((category) => category.products);
  return products.find((product) => product.id === s.venue.secondProductId);
};

describe('PATCH /venues/:venueId/products/:productId/availability', () => {
  it('marks a product sold out, with audit and event; nothing else changes and nothing is deleted', async () => {
    const s = await scene();
    const before = await row(s.venue.secondProductId);
    const response = await s.set(s.waiter, { available: false });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      changed: true,
      id: s.venue.secondProductId,
      available: false,
      version: (before?.version ?? 0) + 1,
    });
    expect(await row(s.venue.secondProductId)).toEqual({
      available: false,
      version: (before?.version ?? 0) + 1,
      price_gross: before?.price_gross,
    });
    expect(await auditOf(s.venue.secondProductId)).toEqual([
      {
        action: 'product.availability_changed',
        actor_type: 'STAFF',
        actor_user_id: s.venue.waiter.id,
        before: { available: true },
        after: { available: false, subject: { name: { hr: 'Cappuccino' } } },
      },
    ]);
    expect(await eventsOf(s.venue.secondProductId)).toEqual([
      {
        type: 'product.availability_changed',
        aggregate_type: 'product',
        payload: { version: (before?.version ?? 0) + 1 },
      },
    ]);
  });

  it('the same state again is no change: no version, no audit, no event', async () => {
    const s = await scene();
    const first = await s.set(s.waiter, { available: false });
    const again = await s.set(s.waiter, { available: false });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...first.body, changed: false });
    expect(await auditOf(s.venue.secondProductId)).toHaveLength(1);
    expect(await eventsOf(s.venue.secondProductId)).toHaveLength(1);
    // From the beginning too: already available.
    const other = await s.waiter
      .patch(`${API}/venues/${s.venue.venueId}/products/${s.venue.productId}/availability`)
      .set(browser)
      .send({ available: true });
    expect(other.body.changed).toBe(false);
  });

  it('two people at once: one change', async () => {
    const s = await scene();
    const answers = await Promise.all([
      s.set(s.waiter, { available: false }),
      s.set(s.owner, { available: false }),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(answers.filter((answer) => answer.body.changed === true)).toHaveLength(1);
    expect(await auditOf(s.venue.secondProductId)).toHaveLength(1);
  });

  it('takes only `available`, as a boolean', async () => {
    const s = await scene();
    for (const body of [
      {},
      { available: 'false' },
      { available: null },
      { available: false, priceGross: 1 },
      { available: false, name: { hr: 'Novo' } },
    ]) {
      expect((await s.set(s.waiter, body)).status, JSON.stringify(body)).toBe(422);
    }
    expect((await row(s.venue.secondProductId))?.available).toBe(true);
  });

  it('an unknown or deleted product is 404', async () => {
    const s = await scene();
    const unknown = await s.waiter
      .patch(`${API}/venues/${s.venue.venueId}/products/${uuidv7()}/availability`)
      .set(browser)
      .send({ available: false });
    expect(unknown.status).toBe(404);
    await t.db.owner.query('UPDATE products SET deleted_at = now() WHERE id = $1', [
      s.venue.secondProductId,
    ]);
    expect((await s.set(s.waiter, { available: false })).status).toBe(404);
  });
});

describe('who may do what', () => {
  it('every role switches it; the owner and waiters change nothing else of a product (A-213)', async () => {
    const s = await scene();
    const secondWaiter = await signIn(t, s.venue.secondWaiter.email);
    let available = true;
    for (const agent of [s.owner, s.waiter, secondWaiter]) {
      available = !available;
      expect((await s.set(agent, { available })).body.changed).toBe(true);
    }

    const etag = (await s.owner.get(s.url)).headers.etag ?? '"0"';
    for (const agent of [s.owner, s.waiter, secondWaiter]) {
      for (const body of [{ priceGross: 1 }, { name: { hr: 'Hack' } }, { available: true }]) {
        const refused = await agent.patch(s.url).set(browser).set('If-Match', etag).send(body);
        expect(refused.status, JSON.stringify(body)).toBe(403);
        expect(refused.body.error.code).toBe('FORBIDDEN');
      }
      expect((await agent.delete(s.url).set(browser).set('If-Match', etag)).status).toBe(403);
    }
    expect((await row(s.venue.secondProductId))?.price_gross).not.toBe(1);
  });

  it('another venue is 404, and its product does not change', async () => {
    const s = await scene();
    const other = await scene();
    const theirs = `${API}/venues/${other.venue.venueId}/products/${other.venue.secondProductId}/availability`;
    expect((await s.waiter.patch(theirs).set(browser).send({ available: false })).status).toBe(404);
    // Its product id on my venue's path: unknown here.
    expect(
      (
        await s.waiter
          .patch(
            `${API}/venues/${s.venue.venueId}/products/${other.venue.secondProductId}/availability`,
          )
          .set(browser)
          .send({ available: false })
      ).status,
    ).toBe(404);
    expect((await row(other.venue.secondProductId))?.available).toBe(true);
  });

  it('a guest has no such route', async () => {
    const s = await scene();
    expect((await s.set(s.guest.agent, { available: false })).status).toBe(401);
  });

  it('a member demoted or disabled a moment ago is refused', async () => {
    const s = await scene();
    await t.db.owner.query(`UPDATE venue_members SET status = 'DISABLED' WHERE id = $1`, [
      s.venue.waiterMemberId,
    ]);
    expect((await s.set(s.waiter, { available: false })).status).toBe(404);
  });

  it('an editor holding the old version cannot put the old value back unnoticed', async () => {
    const s = await scene();
    const setup = await setupAgent(t);
    const etag = (await setup.get(s.url)).headers.etag ?? '"0"';
    await s.set(s.waiter, { available: false });
    const stale = await setup
      .patch(s.url)
      .set(browser)
      .set('If-Match', etag)
      .send({ available: true });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
  });
});

describe('the guest', () => {
  it('sees it at once: the same request gets the new menu, never a cached one', async () => {
    const s = await scene();
    const first = await s.guest.agent.get(`${API}/guest/menu`);
    expect(first.headers['cache-control']).toBe('private, no-cache');
    const etag = first.headers.etag ?? '';
    expect((await s.guest.agent.get(`${API}/guest/menu`).set('If-None-Match', etag)).status).toBe(
      304,
    );

    await s.set(s.waiter, { available: false });
    const after = await s.guest.agent.get(`${API}/guest/menu`).set('If-None-Match', etag);
    expect(after.status).toBe(200);
    expect(after.headers.etag).not.toBe(etag);
    // Still on the menu, marked: nothing disappears.
    expect((await guestProduct(s))?.available).toBe(false);

    await s.set(s.waiter, { available: true });
    expect((await guestProduct(s))?.available).toBe(true);
    // Back as it was, and still a new version: a phone just reads it once more.
    const back = await s.guest.agent.get(`${API}/guest/menu`).set('If-None-Match', etag);
    expect(back.status).toBe(200);
  });

  it('a revalidation that answers 304 never assembles the menu: one read of the version', async () => {
    const s = await scene();
    const assemble = vi.spyOn(t.app.get(MenuService), 'guestMenu');
    try {
      const first = await s.guest.agent.get(`${API}/guest/menu`);
      expect(first.status).toBe(200);
      expect(assemble).toHaveBeenCalledTimes(1);
      const etag = first.headers.etag ?? '';

      assemble.mockClear();
      const cached = await s.guest.agent.get(`${API}/guest/menu`).set('If-None-Match', etag);
      expect(cached.status).toBe(304);
      expect(cached.text).toBe('');
      expect(cached.headers.etag).toBe(etag);
      expect(assemble).not.toHaveBeenCalled();

      // A changed menu is assembled again.
      await s.set(s.waiter, { available: false });
      const changed = await s.guest.agent.get(`${API}/guest/menu`).set('If-None-Match', etag);
      expect(changed.status).toBe(200);
      expect(assemble).toHaveBeenCalledTimes(1);
    } finally {
      assemble.mockRestore();
    }
  });

  it('every change of what the menu is built from moves the tag; an unrelated one does not', async () => {
    const s = await scene();
    const tag = async () => (await s.guest.agent.get(`${API}/guest/menu`)).headers.etag;
    const venueId = s.venue.venueId;
    let last = await tag();
    for (const sql of [
      'UPDATE products SET sort_order = sort_order + 1 WHERE venue_id = $1',
      'UPDATE categories SET sort_order = sort_order + 1 WHERE venue_id = $1',
      'UPDATE modifier_groups SET sort_order = sort_order + 1 WHERE venue_id = $1',
      'UPDATE modifiers SET sort_order = sort_order + 1 WHERE venue_id = $1',
      'UPDATE product_modifier_groups SET sort_order = sort_order + 1 WHERE venue_id = $1',
    ]) {
      await t.db.owner.query(sql, [venueId]);
      const now = await tag();
      expect(now, sql).not.toBe(last);
      last = now;
    }

    await t.db.owner.query(`UPDATE tables SET capacity = 4 WHERE venue_id = $1`, [venueId]);
    await placeOrder(s.guest.agent, {
      items: [{ productId: s.venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    expect(await tag()).toBe(last);
  });

  it('the tag of another venue at the same version is different', async () => {
    const [a, b] = [await scene(), await scene()];
    const tagOf = async (s: Scene) => (await s.guest.agent.get(`${API}/guest/menu`)).headers.etag;
    expect(await tagOf(a)).not.toBe(await tagOf(b));
  });

  it('cannot order it: PRODUCT_UNAVAILABLE. Back on offer, it can be ordered', async () => {
    const s = await scene();
    const order = () =>
      placeOrder(s.guest.agent, {
        items: [{ productId: s.venue.secondProductId, quantity: 1 }],
        expectedTotal: 320,
      });
    await s.set(s.waiter, { available: false });
    const refused = await order();
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.error.code).toBe('PRODUCT_UNAVAILABLE');

    await s.set(s.waiter, { available: true });
    expect((await order()).status).toBe(201);
  });

  it('an order already sent is not touched', async () => {
    const s = await scene();
    const placed = await placeOrder(s.guest.agent, {
      items: [{ productId: s.venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    expect(placed.status).toBe(201);
    await s.set(s.waiter, { available: false });
    const orderUrl = `${API}/venues/${s.venue.venueId}/orders/${placed.body.id as string}`;
    const order = await s.waiter.get(orderUrl);
    expect(order.body).toMatchObject({ status: 'PENDING', version: 0 });
    expect(order.body.items).toHaveLength(1);
    const accepted = await s.waiter
      .post(`${orderUrl}/transitions`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CONFIRMED' });
    expect(accepted.status).toBe(200);
  });

  it('a change through the administration tells them too', async () => {
    const s = await scene();
    const setup = await setupAgent(t);
    const etag = (await setup.get(s.url)).headers.etag ?? '"0"';
    const changed = await setup
      .patch(s.url)
      .set(browser)
      .set('If-Match', etag)
      .send({ available: false });
    expect(changed.status).toBe(200);
    expect((await eventsOf(s.venue.secondProductId)).map((event) => event.type)).toEqual([
      'product.availability_changed',
    ]);
    // A price change is announced as a change of the menu (A-214, 5), with nothing but the version.
    const price = await setup
      .patch(s.url)
      .set(browser)
      .set('If-Match', changed.headers.etag ?? '"0"')
      .send({ priceGross: 400 });
    expect(price.status).toBe(200);
    const events = await eventsOf(s.venue.secondProductId);
    expect(events.map((event) => event.type)).toEqual([
      'product.availability_changed',
      'menu.changed',
    ]);
    expect(events[1]).toEqual({
      type: 'menu.changed',
      aggregate_type: 'product',
      payload: { version: (await row(s.venue.secondProductId))?.version },
    });
  });
});
