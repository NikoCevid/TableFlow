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
  escalateWhenDue,
} from './support/harness.ts';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({
    database: 'events',
    env: { GUEST_OPEN_ORDERS_PER_SESSION_MAX: '50', GUEST_OPEN_ORDERS_PER_TABLE_MAX: '500' },
  });
});

afterAll(async () => {
  await t.close();
});

let counter = 0;
interface Scene {
  readonly venue: VenueWithUsers;
  readonly waiter: supertest.Agent;
  readonly guest: SeatedGuest;
  events(query?: string): Promise<supertest.Response>;
  order(): Promise<string>;
}
async function scene(): Promise<Scene> {
  counter += 1;
  const venue = await createVenue(t, `Events${String(counter)}`);
  const owner = await signIn(t, venue.owner.email);
  const waiter = await signIn(t, venue.waiter.email);
  const guest = await seatGuest(t, owner, venue.venueId);
  return {
    venue,
    waiter,
    guest,
    events: (query = '') => waiter.get(`${API}/venues/${venue.venueId}/events${query}`),
    async order() {
      const response = await placeOrder(guest.agent, {
        items: [{ productId: venue.secondProductId, quantity: 1 }],
        expectedTotal: 320,
      });
      expect(response.status).toBe(201);
      return response.body.id as string;
    },
  };
}

describe('GET /venues/:venueId/events (catch-up)', () => {
  it('without `after`: only the current position', async () => {
    const s = await scene();
    expect((await s.events()).body).toEqual({
      events: [],
      lastSeq: 0,
      hasMore: false,
      reset: false,
    });
    await s.order();
    await s.order();
    expect((await s.events()).body).toMatchObject({ events: [], lastSeq: 2 });
  });

  it('after a seq: every committed event since, in order, only {type, id, version, seq}', async () => {
    const s = await scene();
    const first = await s.order();
    const second = await s.order();
    const confirmed = await s.waiter
      .post(`${API}/venues/${s.venue.venueId}/orders/${first}/transitions`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CONFIRMED' });
    expect(confirmed.status).toBe(200);

    const all = await s.events('?after=0');
    expect(all.status).toBe(200);
    expect(all.body).toEqual({
      events: [
        { type: 'order.created', id: first, version: 0, seq: 1 },
        { type: 'order.created', id: second, version: 0, seq: 2 },
        { type: 'order.confirmed', id: first, version: 1, seq: 3 },
      ],
      lastSeq: 3,
      hasMore: false,
      reset: false,
    });
    expect((await s.events('?after=2')).body.events).toEqual([
      { type: 'order.confirmed', id: first, version: 1, seq: 3 },
    ]);
    expect((await s.events('?after=3')).body).toEqual({
      events: [],
      lastSeq: 3,
      hasMore: false,
      reset: false,
    });
    // Published or not makes no difference: a committed event is a fact.
    await t.db.owner.query(
      'UPDATE outbox_events SET published_at = now() WHERE venue_id = $1 AND seq = 2',
      [s.venue.venueId],
    );
    expect((await s.events('?after=0')).body.events).toHaveLength(3);
  });

  it('pages with `limit` and `hasMore`', async () => {
    const s = await scene();
    for (let n = 0; n < 5; n += 1) await s.order();
    const page = await s.events('?after=0&limit=2');
    expect(page.body).toMatchObject({ lastSeq: 5, hasMore: true, reset: false });
    expect(page.body.events.map((e: { seq: number }) => e.seq)).toEqual([1, 2]);
    const next = await s.events('?after=2&limit=2');
    expect(next.body.events.map((e: { seq: number }) => e.seq)).toEqual([3, 4]);
    const last = await s.events('?after=4&limit=2');
    expect(last.body).toMatchObject({ hasMore: false });
    expect(last.body.events.map((e: { seq: number }) => e.seq)).toEqual([5]);
  });

  it('`reset` when the history is gone or the position is not this venue’s', async () => {
    const s = await scene();
    for (let n = 0; n < 3; n += 1) await s.order();
    // A position from the future (another venue, or a restored database).
    expect((await s.events('?after=99')).body).toEqual({
      events: [],
      lastSeq: 3,
      hasMore: false,
      reset: true,
    });
    // The retention job purged the oldest events.
    await t.db.owner.query('DELETE FROM outbox_events WHERE venue_id = $1 AND seq <= 2', [
      s.venue.venueId,
    ]);
    expect((await s.events('?after=0')).body).toMatchObject({ events: [], reset: true });
    expect((await s.events('?after=2')).body).toMatchObject({ reset: false });
    expect((await s.events('?after=2')).body.events).toHaveLength(1);
  });

  it('escalations appear as events and on the order', async () => {
    const s = await scene();
    await t.db.owner.query('UPDATE venues SET unacknowledged_alert_seconds = 10 WHERE id = $1', [
      s.venue.venueId,
    ]);
    const id = await s.order();
    expect(
      (await s.waiter.get(`${API}/venues/${s.venue.venueId}/orders/${id}`)).body,
    ).toMatchObject({ escalatedAt: null });
    await escalateWhenDue(t, id);
    expect((await s.events('?after=1')).body.events).toEqual([
      { type: 'order.escalated', id, version: 0, seq: 2 },
    ]);
    const order = await s.waiter.get(`${API}/venues/${s.venue.venueId}/orders/${id}`);
    expect(order.body.escalatedAt).toEqual(expect.any(String));
    // The order itself did not change.
    expect(order.body.version).toBe(0);
  }, 30_000);

  it('a hole in the middle of the history is a `reset` too, never a silent skip', async () => {
    const s = await scene();
    for (let n = 0; n < 5; n += 1) await s.order();
    await t.db.owner.query('DELETE FROM outbox_events WHERE venue_id = $1 AND seq = 3', [
      s.venue.venueId,
    ]);
    expect((await s.events('?after=1')).body).toMatchObject({ events: [], reset: true });
    expect((await s.events('?after=3')).body.events).toHaveLength(2);
  });

  it('validates the query', async () => {
    const s = await scene();
    for (const query of [
      '?after=-1',
      '?after=abc',
      '?after=1.5',
      '?limit=0',
      '?limit=501',
      '?x=1',
    ]) {
      expect((await s.events(query)).status, query).toBe(422);
    }
  });

  it('another venue’s events do not exist here', async () => {
    const a = await scene();
    const b = await scene();
    await a.order();
    expect((await b.waiter.get(`${API}/venues/${a.venue.venueId}/events?after=0`)).status).toBe(
      404,
    );
  });
});
