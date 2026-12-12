import { Writable } from 'node:stream';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../src/infra/logging/logger.ts';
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
 * A-213 B15: a venue may take QR orders only from guests in the café. Off by
 * default; only the platform turns it on and sets the venue's position and
 * radius. The guest's phone reports where it is ONCE per session, when they
 * order; the server keeps the outcome only. Staff can let a table's guests
 * through by hand (audited).
 *
 * The guest's position must never reach the database, the log or the audit:
 * the last describe sends unmistakable coordinates and searches every table
 * and every log line for them.
 */

/** Zagreb, Trg bana Jelačića: the venue of these tests. */
const VENUE = { latitude: 45.81315, longitude: 15.97705 };
/** About 30 m north of it. Digits no venue setting or id contains. */
const NEAR = { latitude: 45.8134197531, longitude: 15.977058642, accuracy: 15 };
/** About 2.2 km away (Maksimir). */
const FAR = { latitude: 45.8312864197, longitude: 16.0071975308, accuracy: 10 };
/** Every run of digits a stored or logged position could show. */
const MARKS = ['8134197', '9770586', '8312864', '0071975'];

const lines: string[] = [];
const sink = new Writable({
  write(chunk: Buffer, _encoding, callback) {
    lines.push(chunk.toString());
    callback();
  },
});

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let platform: supertest.Agent;
let owner: supertest.Agent;
let waiter: supertest.Agent;
let otherOwner: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'location_check', logger: createLogger('debug', sink) });
  a = await createVenue(t, 'LocA');
  b = await createVenue(t, 'LocB');
  platform = await signIn(t, a.platform.email);
  owner = await signIn(t, a.owner.email);
  waiter = await signIn(t, a.waiter.email);
  otherOwner = await signIn(t, b.owner.email);
});

afterAll(async () => {
  await t.close();
});

const venueUrl = (venueId: string) => `${API}/venues/${venueId}`;

async function patchVenue(agent: supertest.Agent, venueId: string, body: object) {
  const etag = (await agent.get(venueUrl(venueId))).headers.etag ?? '"0"';
  return agent.patch(venueUrl(venueId)).set(browser).set('If-Match', etag).send(body);
}

const reportLocation = (guest: supertest.Agent, body: object) =>
  guest.post(`${API}/guest/session/location`).set(browser).send(body);

const espresso = () => ({
  items: [{ productId: a.secondProductId, quantity: 1 }],
  expectedTotal: 320,
});

const pass = (agent: supertest.Agent, venueId: string, tableId: string) =>
  agent
    .post(`${venueUrl(venueId)}/tables/${tableId}/location-pass`)
    .set(browser)
    .send();

describe('the setting: per venue, off by default, the platform only', () => {
  it('is off for a new venue: nothing asked, orders go through, a report is refused', async () => {
    const venue = await platform.get(venueUrl(a.venueId));
    expect(venue.body).toMatchObject({
      locationCheck: false,
      latitude: null,
      longitude: null,
      locationRadiusM: 150,
    });
    const seated = await seatGuest(t, a.venueId);
    const session = await seated.agent.get(`${API}/guest/session`);
    expect(session.body.location).toEqual({ required: false, outcome: null });
    expect((await placeOrder(seated.agent, espresso())).status).toBe(201);
    const report = await reportLocation(seated.agent, NEAR);
    expect(report.status).toBe(409);
    expect(report.body.error.code).toBe('CONFLICT');
  });

  it('the owner and the waiter cannot turn it on; the platform can, only with a position', async () => {
    for (const agent of [owner, waiter]) {
      const refused = await patchVenue(agent, a.venueId, { locationCheck: true, ...VENUE });
      expect(refused.status).toBe(403);
    }
    const noPosition = await patchVenue(platform, a.venueId, { locationCheck: true });
    expect(noPosition.status).toBe(422);
    expect(noPosition.body.error.details.issues).toEqual([
      { path: 'locationCheck', message: 'needs_position' },
    ]);
    const half = await patchVenue(platform, a.venueId, { latitude: VENUE.latitude });
    expect(half.status).toBe(422);
    const radius = await patchVenue(platform, a.venueId, { locationRadiusM: 20 });
    expect(radius.status).toBe(422);

    const on = await patchVenue(platform, a.venueId, {
      locationCheck: true,
      ...VENUE,
      locationRadiusM: 200,
    });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ locationCheck: true, ...VENUE, locationRadiusM: 200 });

    // Audited as a settings change, the venue's own position included.
    const audit = await t.db.owner.query<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit_logs WHERE venue_id = $1 AND action = 'venue.updated'
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [a.venueId],
    );
    expect(audit.rows[0]?.after).toEqual({ locationCheck: true, ...VENUE, locationRadiusM: 200 });
    // The database refuses it on without a position, whoever writes.
    await expect(
      t.db.owner.query(`UPDATE venues SET location_check = true WHERE id = $1`, [b.venueId]),
    ).rejects.toThrow(/venues_location_check_needs_position/);
  });
});

describe('the guest: asked once when ordering, the outcome only is kept', () => {
  it('ordering is refused until the guest is found inside; outside, refused and vague do not count', async () => {
    const seated = await seatGuest(t, a.venueId);
    const session = await seated.agent.get(`${API}/guest/session`);
    expect(session.body.location).toEqual({ required: true, outcome: null });
    // Reading the menu is never refused.
    expect((await seated.agent.get(`${API}/guest/menu`)).status).toBe(200);

    const refused = await placeOrder(seated.agent, espresso());
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('LOCATION_REQUIRED');

    const far = await reportLocation(seated.agent, FAR);
    expect(far.status).toBe(200);
    expect(far.body).toEqual({ outcome: 'OUTSIDE' });
    expect((await placeOrder(seated.agent, espresso())).body.error.code).toBe('LOCATION_REQUIRED');

    expect((await reportLocation(seated.agent, { outcome: 'REFUSED' })).body).toEqual({
      outcome: 'REFUSED',
    });
    // The phone's accuracy is coarser than the radius: it says nothing.
    expect((await reportLocation(seated.agent, { ...NEAR, accuracy: 900 })).body).toEqual({
      outcome: 'UNAVAILABLE',
    });
    expect((await placeOrder(seated.agent, espresso())).body.error.code).toBe('LOCATION_REQUIRED');

    expect((await reportLocation(seated.agent, NEAR)).body).toEqual({ outcome: 'INSIDE' });
    expect((await placeOrder(seated.agent, espresso())).status).toBe(201);
    // Once inside, the session is not asked again: a later report changes nothing.
    expect((await reportLocation(seated.agent, FAR)).body).toEqual({ outcome: 'INSIDE' });
    expect((await seated.agent.get(`${API}/guest/session`)).body.location).toEqual({
      required: true,
      outcome: 'INSIDE',
    });
  });

  it('a guest cannot claim to be inside, nor send anything but a position or a reason', async () => {
    const seated = await seatGuest(t, a.venueId);
    for (const body of [
      { outcome: 'INSIDE' },
      { outcome: 'STAFF_ALLOWED' },
      { latitude: 45.8, longitude: 15.9 },
      { ...NEAR, distance: 1 },
      { latitude: 145.8134197531, longitude: 15.977058642, accuracy: 5 },
    ]) {
      const response = await reportLocation(seated.agent, body);
      expect(response.status).toBe(422);
      expect(JSON.stringify(response.body)).not.toMatch(/8134197|9770586/);
    }
    // Without a guest session: no.
    expect((await reportLocation(t.request(), NEAR)).status).toBe(401);
  });
});

describe('staff let a table through by hand', () => {
  it('a waiter passes the guests now at a table; it is audited; the platform cannot', async () => {
    const seated = await seatGuest(t, a.venueId);
    const neighbour = await seatGuest(t, a.venueId, seated.table);
    await reportLocation(neighbour.agent, { outcome: 'REFUSED' });
    expect((await placeOrder(seated.agent, espresso())).body.error.code).toBe('LOCATION_REQUIRED');

    // Not the platform (it never runs the evening), not another venue.
    expect((await pass(platform, a.venueId, seated.table.id)).status).toBe(404);
    expect((await pass(otherOwner, a.venueId, seated.table.id)).status).toBe(404);

    const passed = await pass(waiter, a.venueId, seated.table.id);
    expect(passed.status).toBe(200);
    expect(passed.body).toEqual({ sessions: 2 });
    expect((await seated.agent.get(`${API}/guest/session`)).body.location.outcome).toBe(
      'STAFF_ALLOWED',
    );
    expect((await placeOrder(seated.agent, espresso())).status).toBe(201);
    expect((await placeOrder(neighbour.agent, espresso())).status).toBe(201);

    const audit = await t.db.owner.query<{ actor_user_id: string; after: unknown }>(
      `SELECT actor_user_id, after FROM audit_logs
        WHERE venue_id = $1 AND action = 'table.location_pass' AND entity_id = $2`,
      [a.venueId, seated.table.id],
    );
    expect(audit.rows).toEqual([
      {
        actor_user_id: a.waiter.id,
        after: { sessions: 2, subject: { table: expect.any(Object) as unknown } },
      },
    ]);

    // A guest who scans after the pass is asked as usual.
    const later = await seatGuest(t, a.venueId, seated.table);
    expect((await placeOrder(later.agent, espresso())).body.error.code).toBe('LOCATION_REQUIRED');
    // The owner may pass too.
    expect((await pass(owner, a.venueId, seated.table.id)).body).toEqual({ sessions: 1 });
  });

  it('a venue that does not check has nothing to pass', async () => {
    const seated = await seatGuest(t, b.venueId);
    const response = await pass(otherOwner, b.venueId, seated.table.id);
    expect(response.status).toBe(409);
  });
});

describe("the guest's position never reaches the database, the log or the audit", () => {
  it('after reports inside, outside, vague and invalid, no trace of the coordinates anywhere', async () => {
    const seated = await seatGuest(t, a.venueId);
    await reportLocation(seated.agent, FAR);
    await reportLocation(seated.agent, { ...NEAR, accuracy: 900 });
    await reportLocation(seated.agent, { ...NEAR, latitude: 91.8134197531 });
    await reportLocation(seated.agent, NEAR);
    expect((await placeOrder(seated.agent, espresso())).status).toBe(201);
    await t.drain();

    // Every row of every table of the database, as text.
    const tables = await t.db.owner.query<{ name: string }>(
      `SELECT format('%I', tablename) AS name FROM pg_tables WHERE schemaname = 'public'`,
    );
    expect(tables.rows.length).toBeGreaterThan(30);
    const found: string[] = [];
    for (const { name } of tables.rows) {
      const rows = await t.db.owner.query<{ row: string }>(
        `SELECT row_to_json(x)::text AS row FROM ${name} x`,
      );
      for (const { row } of rows.rows) {
        if (MARKS.some((mark) => row.includes(mark))) found.push(`${name}: ${row}`);
      }
    }
    expect(found).toEqual([]);

    // The session keeps the outcome and when, nothing else about the place.
    const session = await t.db.owner.query(
      `SELECT location_outcome, location_checked_at IS NOT NULL AS checked
         FROM guest_sessions WHERE venue_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [a.venueId],
    );
    expect(session.rows[0]).toEqual({ location_outcome: 'INSIDE', checked: true });

    // The log saw the requests (debug level: every request line), never a coordinate.
    const log = lines.join('');
    expect(log).toContain('/api/v1/guest/session/location');
    expect(MARKS.filter((mark) => log.includes(mark))).toEqual([]);
  });
});
