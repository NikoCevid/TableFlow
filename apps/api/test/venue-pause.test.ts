import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTable,
  createTestApp,
  createVenue,
  placeOrder,
  scan,
  seatGuest,
  setupAgent,
  signIn,
} from './support/harness.ts';

/**
 * One switch stops QR ordering for the whole venue (phase 13, A-172; A-213:
 * "Zaustavi naručivanje" on the board): the operational fallback when the
 * board cannot be watched (a broken tablet, a power cut, the bar overwhelmed).
 * Guests are told; nothing new is accepted until it is switched back on.
 * PUT /venues/:venueId/ordering, `venue.ordering`: the owner and the waiters,
 * never the platform; the venue's settings no longer carry it.
 */

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let owner: supertest.Agent;
let waiter: supertest.Agent;
let platform: supertest.Agent;
let otherOwner: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'venue_pause' });
  a = await createVenue(t, 'PauseA');
  b = await createVenue(t, 'PauseB');
  owner = await signIn(t, a.owner.email);
  waiter = await signIn(t, a.waiter.email);
  platform = await signIn(t, a.platform.email);
  otherOwner = await signIn(t, b.owner.email);
});

afterAll(async () => {
  await t.close();
});

const venueUrl = (venueId: string) => `${API}/venues/${venueId}`;

async function setOrdering(
  agent: supertest.Agent,
  venueId: string,
  orderingEnabled: boolean,
  ifMatch?: string,
) {
  const etag = ifMatch ?? (await agent.get(venueUrl(venueId))).headers.etag ?? '"0"';
  return agent
    .put(`${venueUrl(venueId)}/ordering`)
    .set(browser)
    .set('If-Match', etag)
    .send({ orderingEnabled });
}

const espresso = () => ({
  items: [{ productId: a.secondProductId, quantity: 1 }],
  expectedTotal: 320,
});

const auditOf = async (venueId: string) =>
  (
    await t.db.owner.query<{ actor_user_id: string; before: unknown; after: unknown }>(
      `SELECT actor_user_id, before, after FROM audit_logs
        WHERE venue_id = $1 AND action = 'venue.ordering_changed' ORDER BY created_at, id`,
      [venueId],
    )
  ).rows;

describe('pausing QR ordering for the whole venue', () => {
  it('a waiter pauses: scanning and ordering are refused with ORDERING_PAUSED, and it is audited', async () => {
    const seated = await seatGuest(t, a.venueId);
    const otherTable = await createTable(await setupAgent(t), a.venueId);

    const paused = await setOrdering(waiter, a.venueId, false);
    expect(paused.status).toBe(200);
    expect(paused.body.orderingEnabled).toBe(false);
    expect(paused.headers.etag).toBe(`"${String(paused.body.version)}"`);

    // A seated guest sees it and cannot send.
    const session = await seated.agent.get(`${API}/guest/session`);
    expect(session.body.orderingEnabled).toBe(false);
    const refused = await placeOrder(seated.agent, espresso());
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ORDERING_PAUSED');
    // A new scan anywhere in the venue is told the same.
    const scanned = await scan(t, otherTable.token);
    expect(scanned.body.error.code).toBe('ORDERING_PAUSED');

    // Switched back on by the owner: the same guest orders again.
    expect((await setOrdering(owner, a.venueId, true)).status).toBe(200);
    expect((await placeOrder(seated.agent, espresso())).status).toBe(201);

    expect(await auditOf(a.venueId)).toEqual([
      {
        actor_user_id: a.waiter.id,
        before: { orderingEnabled: true },
        after: { orderingEnabled: false },
      },
      {
        actor_user_id: a.owner.id,
        before: { orderingEnabled: false },
        after: { orderingEnabled: true },
      },
    ]);
  });

  it('the same state again changes nothing, even with an older ETag; a stale ETag otherwise is refused', async () => {
    const before = await owner.get(venueUrl(a.venueId));
    const stale = before.headers.etag ?? '"0"';
    const audits = (await auditOf(a.venueId)).length;
    const same = await setOrdering(owner, a.venueId, true, '"0"');
    expect(same.status).toBe(200);
    expect(same.body.version).toBe(before.body.version);
    expect(await auditOf(a.venueId)).toHaveLength(audits);

    expect((await setOrdering(waiter, a.venueId, false, stale)).status).toBe(200);
    // Someone else read the venue before that change and wants it on again: refused.
    const conflict = await setOrdering(owner, a.venueId, true, stale);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('VERSION_CONFLICT');
    expect((await setOrdering(owner, a.venueId, true)).status).toBe(200);

    // If-Match is required; nothing but the switch is accepted.
    const bare = await owner
      .put(`${venueUrl(a.venueId)}/ordering`)
      .set(browser)
      .send({ orderingEnabled: false });
    expect(bare.status).toBe(422);
    const extra = await owner
      .put(`${venueUrl(a.venueId)}/ordering`)
      .set(browser)
      .set('If-Match', (await owner.get(venueUrl(a.venueId))).headers.etag ?? '"0"')
      .send({ orderingEnabled: false, name: 'Drugo ime' });
    expect(extra.status).toBe(422);
    expect((await owner.get(venueUrl(a.venueId))).body.orderingEnabled).toBe(true);
  });

  it('only one venue is affected; the platform cannot switch it, nor the settings carry it', async () => {
    const guestB = await seatGuest(t, b.venueId);
    expect((await setOrdering(owner, a.venueId, false)).status).toBe(200);
    try {
      expect(
        (
          await placeOrder(guestB.agent, {
            items: [{ productId: b.secondProductId, quantity: 1 }],
            expectedTotal: 320,
          })
        ).status,
      ).toBe(201);
      // An owner of another venue cannot even see it.
      expect((await setOrdering(otherOwner, a.venueId, true)).status).toBe(404);
      // The platform sets venues up; the evening's switches are not its own (A-213).
      expect((await setOrdering(platform, a.venueId, true)).status).toBe(404);
      // The settings no longer carry the switch.
      const etag = (await platform.get(venueUrl(a.venueId))).headers.etag ?? '"0"';
      const viaSettings = await platform
        .patch(venueUrl(a.venueId))
        .set(browser)
        .set('If-Match', etag)
        .send({ orderingEnabled: true });
      expect(viaSettings.status).toBe(422);
      expect((await owner.get(venueUrl(a.venueId))).body.orderingEnabled).toBe(false);
    } finally {
      expect((await setOrdering(owner, a.venueId, true)).status).toBe(200);
    }
  });

  it('a table paused on its own stays paused when the venue is switched back on', async () => {
    const table = await createTable(await setupAgent(t), a.venueId);
    const tableUrl = `${venueUrl(a.venueId)}/tables/${table.id}`;
    const pausedTable = await waiter
      .put(`${tableUrl}/ordering`)
      .set(browser)
      .set('If-Match', (await waiter.get(tableUrl)).headers.etag ?? '"0"')
      .send({ orderingEnabled: false });
    expect(pausedTable.status).toBe(200);
    expect((await setOrdering(waiter, a.venueId, false)).status).toBe(200);
    expect((await setOrdering(waiter, a.venueId, true)).status).toBe(200);
    expect((await scan(t, table.token)).body.error.code).toBe('ORDERING_PAUSED');
  });
});
