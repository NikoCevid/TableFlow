import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  auditActions,
  browser,
  createTable,
  createTestApp,
  createVenue,
  placeOrder,
  scan,
  seatGuest,
  signIn,
} from './support/harness.ts';

/**
 * One switch stops QR ordering for the whole venue (phase 13, A-172): the
 * operational fallback when the board cannot be watched (a broken tablet,
 * a power cut, the kitchen overwhelmed). Guests are told; nothing new is
 * accepted until a manager switches it back on.
 */

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let manager: supertest.Agent;
let waiter: supertest.Agent;
let otherManager: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'venue_pause' });
  a = await createVenue(t, 'PauseA');
  b = await createVenue(t, 'PauseB');
  manager = await signIn(t, a.manager.email);
  waiter = await signIn(t, a.waiter.email);
  otherManager = await signIn(t, b.manager.email);
});

afterAll(async () => {
  await t.close();
});

async function setOrdering(agent: supertest.Agent, venueId: string, orderingEnabled: boolean) {
  const etag = (await agent.get(`${API}/venues/${venueId}`)).headers.etag ?? '"0"';
  return agent
    .patch(`${API}/venues/${venueId}`)
    .set(browser)
    .set('If-Match', etag)
    .send({ orderingEnabled });
}

const espresso = () => ({
  items: [{ productId: a.secondProductId, quantity: 1 }],
  expectedTotal: 320,
});

describe('pausing QR ordering for the whole venue', () => {
  it('a manager pauses: scanning and ordering are refused with ORDERING_PAUSED, and it is audited', async () => {
    const seated = await seatGuest(t, manager, a.venueId);
    const otherTable = await createTable(manager, a.venueId);

    const paused = await setOrdering(manager, a.venueId, false);
    expect(paused.status).toBe(200);
    expect(paused.body.orderingEnabled).toBe(false);

    // A seated guest sees it and cannot send.
    const session = await seated.agent.get(`${API}/guest/session`);
    expect(session.body.orderingEnabled).toBe(false);
    const refused = await placeOrder(seated.agent, espresso());
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ORDERING_PAUSED');
    // A new scan anywhere in the venue is told the same.
    const scanned = await scan(t, otherTable.token);
    expect(scanned.body.error.code).toBe('ORDERING_PAUSED');

    expect(
      await auditActions(t, `venue_id = $1 AND action = 'venue.updated'`, [a.venueId]),
    ).not.toHaveLength(0);
    const audited = await t.db.owner.query<{ before: unknown; after: unknown }>(
      `SELECT before, after FROM audit_logs WHERE venue_id = $1 AND action = 'venue.updated'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [a.venueId],
    );
    expect(audited.rows[0]).toEqual({
      before: { orderingEnabled: true },
      after: { orderingEnabled: false },
    });

    // Switched back on: the same guest orders again.
    expect((await setOrdering(manager, a.venueId, true)).status).toBe(200);
    expect((await placeOrder(seated.agent, espresso())).status).toBe(201);
  });

  it('only one venue is affected, and only a manager or owner may switch it', async () => {
    const guestB = await seatGuest(t, otherManager, b.venueId);
    expect((await setOrdering(manager, a.venueId, false)).status).toBe(200);
    try {
      expect(
        (
          await placeOrder(guestB.agent, {
            items: [{ productId: b.secondProductId, quantity: 1 }],
            expectedTotal: 320,
          })
        ).status,
      ).toBe(201);
      const byWaiter = await setOrdering(waiter, a.venueId, true);
      expect(byWaiter.status).toBe(403);
      // A manager of another venue cannot even see it.
      expect((await setOrdering(otherManager, a.venueId, true)).status).toBe(404);
    } finally {
      expect((await setOrdering(manager, a.venueId, true)).status).toBe(200);
    }
  });

  it('a table paused on its own stays paused when the venue is switched back on', async () => {
    const table = await createTable(manager, a.venueId);
    const etag = (await manager.get(`${API}/venues/${a.venueId}/tables/${table.id}`)).headers.etag;
    const pausedTable = await manager
      .patch(`${API}/venues/${a.venueId}/tables/${table.id}`)
      .set(browser)
      .set('If-Match', etag ?? '"0"')
      .send({ orderingEnabled: false });
    expect(pausedTable.status).toBe(200);
    expect((await setOrdering(manager, a.venueId, false)).status).toBe(200);
    expect((await setOrdering(manager, a.venueId, true)).status).toBe(200);
    expect((await scan(t, table.token)).body.error.code).toBe('ORDERING_PAUSED');
  });
});
