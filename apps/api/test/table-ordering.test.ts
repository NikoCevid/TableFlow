import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  type CreatedTable,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTable,
  createTestApp,
  createUser,
  createVenue,
  placeOrder,
  scan,
  seatGuest,
  signIn,
} from './support/harness.ts';

/**
 * A-212 part B, 5: a waiter pauses and resumes QR ordering on one table, from
 * the board. A narrow permission (`table.ordering`) and a narrow route: the
 * rest of a table (`PATCH`, delete, deactivate) stays the management's.
 */

let t: TestApp;
let venue: VenueWithUsers;
let other: VenueWithUsers;
let owner: supertest.Agent;
let waiter: supertest.Agent;
let platformAdmin: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'table_ordering' });
  venue = await createVenue(t, 'Pause');
  other = await createVenue(t, 'Elsewhere');
  owner = await signIn(t, venue.owner.email);
  waiter = await signIn(t, venue.waiter.email);
  platformAdmin = await signIn(
    t,
    (await createUser(t, 'platform@example.test', 'Platform', { platformAdmin: true })).email,
  );
});

afterAll(async () => {
  await t.close();
});

const tableUrl = (table: CreatedTable, venueId = venue.venueId) =>
  `${API}/venues/${venueId}/tables/${table.id}`;

async function etagOf(table: CreatedTable): Promise<string> {
  return (await owner.get(tableUrl(table))).headers.etag ?? '';
}

function setOrdering(
  agent: supertest.Agent,
  table: CreatedTable,
  body: Record<string, unknown>,
  etag: string | undefined,
  venueId = venue.venueId,
) {
  const request = agent.put(`${tableUrl(table, venueId)}/ordering`).set(browser);
  return (etag === undefined ? request : request.set('If-Match', etag)).send(body);
}

const order = (guest: supertest.Agent) =>
  placeOrder(guest, {
    items: [{ productId: venue.secondProductId, quantity: 1 }],
    expectedTotal: 320,
  });

const auditOf = async (tableId: string) =>
  (
    await t.db.owner.query<{
      action: string;
      actor_user_id: string;
      before: unknown;
      after: unknown;
    }>(
      `SELECT action, actor_user_id, before, after FROM audit_logs
        WHERE entity_id = $1 AND action = 'table.ordering_changed' ORDER BY created_at, id`,
      [tableId],
    )
  ).rows;

const eventsOf = async (tableId: string) =>
  (
    await t.db.owner.query<{ type: string; aggregate_type: string; payload: unknown }>(
      `SELECT type, aggregate_type, payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY seq`,
      [tableId],
    )
  ).rows;

describe('PUT /venues/:venueId/tables/:tableId/ordering', () => {
  it('a waiter pauses a table: seated guests are told, a new scan too; resumed, they order again', async () => {
    const table = await createTable(platformAdmin, venue.venueId);
    const guest = await seatGuest(t, venue.venueId, table);

    const paused = await setOrdering(
      waiter,
      table,
      { orderingEnabled: false },
      await etagOf(table),
    );
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ id: table.id, orderingEnabled: false, active: true });
    expect(paused.headers.etag).toBe(`"${String(paused.body.version as number)}"`);

    // The guest at the table keeps the session and reads that ordering is paused.
    const session = await guest.agent.get(`${API}/guest/session`);
    expect(session.status).toBe(200);
    expect(session.body.orderingEnabled).toBe(false);
    const refused = await order(guest.agent);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('ORDERING_PAUSED');
    expect((await scan(t, table.token)).body.error.code).toBe('ORDERING_PAUSED');

    const resumed = await setOrdering(
      waiter,
      table,
      { orderingEnabled: true },
      paused.headers.etag,
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body.orderingEnabled).toBe(true);
    expect((await order(guest.agent)).status).toBe(201);

    // Audited each time, as the waiter; the staff's boards are told each time.
    expect(await auditOf(table.id)).toEqual([
      {
        action: 'table.ordering_changed',
        actor_user_id: venue.waiter.id,
        before: { orderingEnabled: true },
        after: { orderingEnabled: false, subject: { table: { number: table.number, name: null } } },
      },
      {
        action: 'table.ordering_changed',
        actor_user_id: venue.waiter.id,
        before: { orderingEnabled: false },
        after: { orderingEnabled: true, subject: { table: { number: table.number, name: null } } },
      },
    ]);
    const events = await eventsOf(table.id);
    expect(events.map((event) => event.type)).toEqual(['table.changed', 'table.changed']);
    expect(events.map((event) => event.aggregate_type)).toEqual(['table', 'table']);
    expect(events.map((event) => event.payload)).toEqual([
      { version: paused.body.version as number },
      { version: resumed.body.version as number },
    ]);
  });

  it('already so: answered as it is, nothing written, even with an old ETag', async () => {
    const table = await createTable(platformAdmin, venue.venueId);
    const etag = await etagOf(table);
    const same = await setOrdering(waiter, table, { orderingEnabled: true }, etag);
    expect(same.status).toBe(200);
    expect(same.headers.etag).toBe(etag);
    expect(await auditOf(table.id)).toEqual([]);
    expect(await eventsOf(table.id)).toEqual([]);

    await setOrdering(waiter, table, { orderingEnabled: false }, etag);
    // Two waiters pausing the same table at once: the second one is not an error.
    expect((await setOrdering(waiter, table, { orderingEnabled: false }, etag)).status).toBe(200);
    expect(await auditOf(table.id)).toHaveLength(1);
  });

  it('needs If-Match, and a stale one is a conflict', async () => {
    const table = await createTable(platformAdmin, venue.venueId);
    const stale = await etagOf(table);
    const missing = await setOrdering(waiter, table, { orderingEnabled: false }, undefined);
    expect(missing.status).toBe(422);
    expect(missing.body.error.details.issues).toEqual([
      { path: 'headers.if-match', message: 'required' },
    ]);
    // The platform renamed the table meanwhile.
    const renamed = await platformAdmin
      .patch(tableUrl(table))
      .set(browser)
      .set('If-Match', stale)
      .send({ name: 'Kod šanka' });
    expect(renamed.status).toBe(200);
    const conflict = await setOrdering(waiter, table, { orderingEnabled: false }, stale);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('VERSION_CONFLICT');
  });

  it('changes nothing but ordering: any other field is refused', async () => {
    const table = await createTable(platformAdmin, venue.venueId);
    const etag = await etagOf(table);
    for (const body of [
      {},
      { orderingEnabled: 'no' },
      { orderingEnabled: false, active: false },
      { orderingEnabled: false, number: '99' },
    ]) {
      const response = await setOrdering(waiter, table, body, etag);
      expect(response.status, JSON.stringify(body)).toBe(422);
    }
    expect((await owner.get(tableUrl(table))).body).toMatchObject({
      orderingEnabled: true,
      active: true,
      number: table.number,
    });
  });

  it('the rest of a table stays the management’s: a waiter may not PATCH, delete or deactivate', async () => {
    const table = await createTable(platformAdmin, venue.venueId);
    const etag = await etagOf(table);
    for (const body of [{ orderingEnabled: false }, { active: false }, { name: 'X' }]) {
      const response = await waiter
        .patch(tableUrl(table))
        .set(browser)
        .set('If-Match', etag)
        .send(body);
      expect(response.status, JSON.stringify(body)).toBe(403);
    }
    expect((await waiter.delete(tableUrl(table)).set(browser).set('If-Match', etag)).status).toBe(
      403,
    );
    // The owner may use the narrow route too.
    expect((await setOrdering(owner, table, { orderingEnabled: false }, etag)).status).toBe(200);
  });

  it('the platform may not (operational, not setup); another venue is 404', async () => {
    const table = await createTable(platformAdmin, venue.venueId);
    const etag = await etagOf(table);
    const asPlatform = await setOrdering(platformAdmin, table, { orderingEnabled: false }, etag);
    expect(asPlatform.status).toBe(404);
    const otherWaiter = await signIn(t, other.waiter.email);
    const foreign = await setOrdering(otherWaiter, table, { orderingEnabled: false }, etag);
    expect(foreign.status).toBe(404);
    // Another venue's table under one's own venue: not found either.
    const crossed = await setOrdering(
      otherWaiter,
      table,
      { orderingEnabled: false },
      etag,
      other.venueId,
    );
    expect(crossed.status).toBe(404);
    expect((await owner.get(tableUrl(table))).body.orderingEnabled).toBe(true);
  });

  it('a waiter disabled a moment ago is refused (the membership as it is now)', async () => {
    const venueC = await createVenue(t, 'Demote');
    const ownerC = await signIn(t, venueC.owner.email);
    const waiterC = await signIn(t, venueC.waiter.email);
    const table = await createTable(platformAdmin, venueC.venueId);
    const etag = (await ownerC.get(tableUrl(table, venueC.venueId))).headers.etag ?? '';
    await t.db.owner.query(
      `UPDATE venue_members SET status = 'DISABLED' WHERE venue_id = $1 AND user_id = $2`,
      [venueC.venueId, venueC.waiter.id],
    );
    const refused = await setOrdering(
      waiterC,
      table,
      { orderingEnabled: false },
      etag,
      venueC.venueId,
    );
    // No longer a member: the venue is not theirs to see at all.
    expect(refused.status).toBe(404);
  });

  it('a PATCH by the platform tells the boards too (table.changed); it cannot pause (A-213)', async () => {
    const table = await createTable(platformAdmin, venue.venueId);
    const pause = await platformAdmin
      .patch(tableUrl(table))
      .set(browser)
      .set('If-Match', await etagOf(table))
      .send({ orderingEnabled: false });
    expect(pause.status).toBe(422);
    const patched = await platformAdmin
      .patch(tableUrl(table))
      .set(browser)
      .set('If-Match', await etagOf(table))
      .send({ name: 'Kod prozora' });
    expect(patched.status).toBe(200);
    expect((await eventsOf(table.id)).map((event) => event.type)).toEqual(['table.changed']);
  });
});
