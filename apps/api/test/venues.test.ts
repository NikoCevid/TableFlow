import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  PASSWORD,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTestApp,
  createUser,
  createVenue,
  signIn,
} from './support/harness.ts';

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let owner: supertest.Agent;
let admin: supertest.Agent;
let waiter: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'venues' });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  owner = await signIn(t, a.owner.email);
  admin = await signIn(t, a.platform.email);
  waiter = await signIn(t, a.waiter.email);
});

afterAll(async () => {
  await t.close();
});

const etagOf = async (agent: supertest.Agent, venueId = a.venueId) =>
  (await agent.get(`${API}/venues/${venueId}`)).headers.etag;

/**
 * PATCH as an editor who has just read the venue: sends the ETag of a fresh GET
 * in If-Match (or `ifMatch` when given). A caller who cannot read the venue has
 * no ETag and sends a made-up one.
 */
const patchVenue = async (
  agent: supertest.Agent,
  body: Record<string, unknown>,
  venueId = a.venueId,
  ifMatch?: string,
) =>
  agent
    .patch(`${API}/venues/${venueId}`)
    .set(browser)
    .set('If-Match', ifMatch ?? (await etagOf(agent, venueId)) ?? '"0"')
    .send(body);

describe('GET /venues', () => {
  it('lists exactly the venues the user is an active member of', async () => {
    const response = await owner.get(`${API}/venues`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject([
      { venueId: a.venueId, venueName: 'Venue A', roles: ['OWNER'] },
    ]);
    expect(response.body).toHaveLength(1);
  });

  it('a user without memberships gets an empty list', async () => {
    const loner = await createUser(t, 'loner@example.test');
    const agent = await signIn(t, loner.email);
    expect((await agent.get(`${API}/venues`)).body).toEqual([]);
  });
});

describe('GET /venues/:venueId', () => {
  it('returns the venue with its Lite defaults to every role', async () => {
    for (const agent of [owner, admin, waiter]) {
      const response = await agent.get(`${API}/venues/${a.venueId}`);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        id: a.venueId,
        name: 'Venue A',
        country: 'HR',
        timezone: 'Europe/Zagreb',
        currency: 'EUR',
        status: 'ACTIVE',
        acceptanceMode: 'MANUAL',
        businessDayCutoffMinutes: 300,
        guestSessionTtlMinutes: 180,
        unacknowledgedAlertSeconds: 60,
      });
    }
  });

  it('another venue, an unknown venue and a malformed id are all 404', async () => {
    for (const id of [
      b.venueId,
      '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07',
      'not-a-uuid',
      "1' OR '1'='1",
    ]) {
      const response = await owner.get(`${API}/venues/${encodeURIComponent(id)}`);
      expect(response.status, id).toBe(404);
      expect(response.body.error.code).toBe('NOT_FOUND');
    }
  });
});

describe('PATCH /venues/:venueId', () => {
  it('the platform updates operational settings; the audit row holds exactly what changed', async () => {
    const response = await patchVenue(admin, {
      name: 'Kafić Novi',
      acceptanceMode: 'AUTO',
      guestSessionTtlMinutes: 120,
      businessDayCutoffMinutes: 300, // unchanged
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      name: 'Kafić Novi',
      acceptanceMode: 'AUTO',
      guestSessionTtlMinutes: 120,
      version: 1,
    });

    const audit = await t.db.owner.query<{
      action: string;
      before: unknown;
      after: unknown;
      actor_user_id: string;
    }>(
      `SELECT action, before, after, actor_user_id FROM audit_logs WHERE entity_type = 'venue' AND entity_id = $1`,
      [a.venueId],
    );
    expect(audit.rows).toEqual([
      {
        action: 'venue.updated',
        before: { name: 'Venue A', acceptanceMode: 'MANUAL', guestSessionTtlMinutes: 180 },
        after: { name: 'Kafić Novi', acceptanceMode: 'AUTO', guestSessionTtlMinutes: 120 },
        actor_user_id: a.platform.id,
      },
    ]);
  });

  it('a change that changes nothing bumps no version and writes no audit row', async () => {
    const before = (await owner.get(`${API}/venues/${a.venueId}`)).body as {
      version: number;
      name: string;
    };
    const response = await patchVenue(admin, { name: before.name });
    expect(response.status).toBe(200);
    expect(response.body.version).toBe(before.version);
    const audit = await t.db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM audit_logs WHERE entity_type = 'venue' AND entity_id = $1`,
      [a.venueId],
    );
    expect(audit.rows[0]?.n).toBe('1');
  });

  it('the owner changes no settings, legal identity included (A-213: the platform does)', async () => {
    for (const body of [
      { name: 'Vlasnikov naziv' },
      { guestSessionIdleMinutes: 30 },
      { legalName: 'Lažno d.o.o.' },
      { city: 'Split', oib: '18683136487' },
    ]) {
      const response = await patchVenue(owner, body);
      expect(response.status, JSON.stringify(body)).toBe(403);
    }
    expect((await owner.get(`${API}/venues/${a.venueId}`)).body.city).toBeNull();

    const asPlatform = await patchVenue(admin, {
      legalName: 'Demo ugostiteljstvo d.o.o.',
      oib: '18683136487',
    });
    expect(asPlatform.status).toBe(200);
    expect(asPlatform.body).toMatchObject({
      legalName: 'Demo ugostiteljstvo d.o.o.',
      oib: '18683136487',
    });
    const audit = await t.db.owner.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE entity_type = 'venue' AND entity_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [a.venueId],
    );
    expect(audit.rows[0]?.action).toBe('venue.legal_updated');
  });

  it('guest sessions: 10 idle minutes by default, set by the platform only (A-213)', async () => {
    const fresh = await createVenue(t, 'IdleDefault');
    const row = await t.db.owner.query<{ guest_session_idle_minutes: number }>(
      `SELECT guest_session_idle_minutes FROM venues WHERE id = $1`,
      [fresh.venueId],
    );
    expect(row.rows[0]?.guest_session_idle_minutes).toBe(10);
    const changed = await patchVenue(admin, { guestSessionIdleMinutes: 15 });
    expect(changed.status).toBe(200);
    expect(changed.body.guestSessionIdleMinutes).toBe(15);
    expect((await patchVenue(admin, { guestSessionIdleMinutes: 10 })).status).toBe(200);
  });

  it('waiters cannot update the venue', async () => {
    const response = await patchVenue(waiter, { name: 'Hacked' });
    expect(response.status).toBe(403);
  });

  it.each([
    { oib: '12345678901' }, // wrong checksum
    { guestSessionTtlMinutes: 5 },
    { businessDayCutoffMinutes: 1440 },
    { unacknowledgedAlertSeconds: 5 },
    { timezone: 'Mars/Olympus' },
    { acceptanceMode: 'MAYBE' },
    {},
  ])('rejects invalid settings %j', async (body) => {
    expect((await patchVenue(admin, body)).status).toBe(422);
  });

  it.each([
    { status: 'ARCHIVED' },
    { currency: 'USD' },
    { country: 'DE' },
    { id: 'x' },
    { version: 99 },
    { createdAt: 'now' },
  ])('refuses to accept the platform-controlled field %j', async (body) => {
    const response = await patchVenue(admin, { name: 'Still Valid', ...body });
    expect(response.status).toBe(422);
    const venue = (await owner.get(`${API}/venues/${a.venueId}`)).body as {
      status: string;
      currency: string;
      country: string;
    };
    expect(venue).toMatchObject({ status: 'ACTIVE', currency: 'EUR', country: 'HR' });
  });

  it('cannot update another venue', async () => {
    const response = await patchVenue(owner, { name: 'Taken Over' }, b.venueId);
    expect(response.status).toBe(404);
    const row = await t.db.owner.query<{ name: string }>(`SELECT name FROM venues WHERE id = $1`, [
      b.venueId,
    ]);
    expect(row.rows[0]?.name).toBe('Venue B');
  });

  it('GET returns the version as a strong ETag, exposed to the web origin', async () => {
    const response = await owner.get(`${API}/venues/${a.venueId}`).set(browser);
    expect(response.headers.etag).toBe(`"${String(response.body.version)}"`);
    expect(response.headers['access-control-expose-headers']).toMatch(/etag/i);
  });

  it('If-Match is required and must name exactly one version', async () => {
    const before = (await owner.get(`${API}/venues/${a.venueId}`)).body as { name: string };
    const missing = await admin
      .patch(`${API}/venues/${a.venueId}`)
      .set(browser)
      .send({ name: 'No Precondition' });
    expect(missing.status).toBe(422);
    expect(missing.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { issues: [{ path: 'headers.if-match', message: 'required' }] },
    });
    for (const header of ['*', 'W/"1"', '"1", "2"', '1', '"-1"', '"1.5"', '"abc"', '""']) {
      const response = await patchVenue(admin, { name: 'Bad Precondition' }, a.venueId, header);
      expect(response.status, header).toBe(422);
      expect(response.body.error.details.issues, header).toEqual([
        { path: 'headers.if-match', message: 'invalid' },
      ]);
    }
    expect((await owner.get(`${API}/venues/${a.venueId}`)).body.name).toBe(before.name);
  });

  it('a write based on a stale read is refused with VERSION_CONFLICT and changes nothing', async () => {
    const stale = await etagOf(admin);
    const first = await patchVenue(admin, { address: 'Ilica 1' }, a.venueId, stale);
    expect(first.status).toBe(200);
    expect(first.headers.etag).toBe(`"${String(first.body.version)}"`);
    expect(first.headers.etag).not.toBe(stale);

    const second = await patchVenue(admin, { address: 'Vlaška 2' }, a.venueId, stale);
    expect(second.status).toBe(409);
    expect(second.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { current_version: first.body.version },
    });
    expect((await owner.get(`${API}/venues/${a.venueId}`)).body.address).toBe('Ilica 1');

    // Re-read, then retry: accepted.
    const retried = await patchVenue(admin, { address: 'Vlaška 2' });
    expect(retried.status).toBe(200);
    expect(retried.body.address).toBe('Vlaška 2');
  });

  it('two simultaneous edits based on the same read: exactly one applies', async () => {
    const before = (await owner.get(`${API}/venues/${a.venueId}`)).body as { version: number };
    const etag = `"${String(before.version)}"`;
    const responses = await Promise.all([
      patchVenue(admin, { city: 'Zagreb' }, a.venueId, etag),
      patchVenue(admin, { contactPhone: '+385 1 234 5678' }, a.venueId, etag),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const after = (await owner.get(`${API}/venues/${a.venueId}`)).body as { version: number };
    expect(after.version).toBe(before.version + 1);
  });

  it('someone who may not edit the venue does not learn its version from the conflict answer', async () => {
    const response = await patchVenue(waiter, { name: 'Hacked' }, a.venueId, '"999999"');
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain('current_version');
    const legal = await patchVenue(owner, { oib: '18683136487' }, a.venueId, '"999999"');
    expect(legal.status).toBe(403);
    expect(JSON.stringify(legal.body)).not.toContain('current_version');
  });
});

describe('a venue that is not ACTIVE', () => {
  it('members get 403 with a reason, strangers still get 404', async () => {
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [b.venueId]);
    try {
      const ownerB = await signIn(t, b.owner.email);
      const member = await ownerB.get(`${API}/venues/${b.venueId}`);
      expect(member.status).toBe(403);
      expect(member.body.error).toMatchObject({
        code: 'FORBIDDEN',
        details: { reason: 'venue_inactive' },
      });
      expect((await owner.get(`${API}/venues/${b.venueId}`)).status).toBe(404);
    } finally {
      await t.db.owner.query(`UPDATE venues SET status = 'ACTIVE' WHERE id = $1`, [b.venueId]);
    }
  });
});

describe('platform administration', () => {
  let admin: supertest.Agent;
  let adminId: string;

  beforeAll(async () => {
    const user = await createUser(t, 'platform@example.test', 'Platform Admin', {
      platformAdmin: true,
    });
    adminId = user.id;
    admin = await signIn(t, user.email);
  });

  it('only a platform administrator can create or list venues', async () => {
    for (const agent of [owner, waiter]) {
      expect((await agent.get(`${API}/platform/venues`)).status).toBe(403);
      const response = await agent
        .post(`${API}/platform/venues`)
        .set(browser)
        .send({ name: 'X', ownerEmail: 'x@example.test' });
      expect(response.status).toBe(403);
    }
    expect((await t.request().get(`${API}/platform/venues`)).status).toBe(401);
    expect((await t.db.owner.query(`SELECT 1 FROM venues WHERE name = 'X'`)).rowCount).toBe(0);
  });

  it('creates a venue with defaults and invites its first owner in one step', async () => {
    const response = await admin.post(`${API}/platform/venues`).set(browser).send({
      name: 'Bar Novi',
      ownerEmail: 'Novi.Vlasnik@example.test',
      legalName: 'Bar Novi d.o.o.',
      oib: '18683136487',
      city: 'Rijeka',
    });
    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      id: expect.any(String),
      name: 'Bar Novi',
      ownerInvitation: {
        id: expect.any(String),
        email: 'novi.vlasnik@example.test',
        expiresAt: expect.any(String),
      },
      // A-189: the owner's link, once; 7 days (A-212); not mailed unless asked.
      setupLink: { url: expect.any(String), expiresAt: expect.any(String), emailed: false },
    });
    const venueId = response.body.id as string;
    const left = Date.parse(response.body.setupLink.expiresAt as string) - t.clock.now().getTime();
    expect(left).toBeLessThanOrEqual(7 * 24 * 3_600_000);
    expect(left).toBeGreaterThan(7 * 24 * 3_600_000 - 5000);

    const row = await t.db.owner.query(
      `SELECT name, legal_name, oib, city, status, currency, country, timezone, acceptance_mode FROM venues WHERE id = $1`,
      [venueId],
    );
    expect(row.rows[0]).toEqual({
      name: 'Bar Novi',
      legal_name: 'Bar Novi d.o.o.',
      oib: '18683136487',
      city: 'Rijeka',
      status: 'ACTIVE',
      currency: 'EUR',
      country: 'HR',
      timezone: 'Europe/Zagreb',
      acceptance_mode: 'MANUAL',
    });
    const audit = await t.db.owner.query<{
      action: string;
      actor_type: string;
      actor_user_id: string;
    }>(`SELECT action, actor_type, actor_user_id FROM audit_logs WHERE venue_id = $1`, [venueId]);
    expect(audit.rows).toEqual([
      { action: 'venue.created', actor_type: 'PLATFORM', actor_user_id: adminId },
      { action: 'invitation.created', actor_type: 'PLATFORM', actor_user_id: adminId },
    ]);

    // The invited person becomes the OWNER, through the link (nothing was mailed).
    await t.drain();
    expect(t.emails.lastTo('novi.vlasnik@example.test')).toBeUndefined();
    const token = (response.body.setupLink.url as string).split('#token=')[1] ?? '';
    const accepted = await t
      .request()
      .post(`${API}/auth/invitations/accept`)
      .set(browser)
      .send({ token, name: 'Novi Vlasnik', password: PASSWORD });
    expect(accepted.status).toBe(200);
    expect(accepted.body.memberships).toMatchObject([{ venueId, roles: ['OWNER'] }]);

    // The platform administrator sets the venue up (A-188) without becoming a
    // member of it, and never sees its orders.
    expect((await admin.get(`${API}/venues/${venueId}`)).status).toBe(200);
    expect((await admin.get(`${API}/venues/${venueId}/members`)).status).toBe(200);
    expect((await admin.get(`${API}/venues/${venueId}/orders`)).status).toBe(404);
    expect((await admin.get(`${API}/venues`)).body).toEqual([]);
  });

  it('a failed creation leaves nothing behind', async () => {
    const before = await t.db.owner.query<{ n: string }>(`SELECT count(*) AS n FROM venues`);
    const response = await admin
      .post(`${API}/platform/venues`)
      .set(browser)
      .send({ name: 'Bez vlasnika' });
    expect(response.status).toBe(422);
    const invalidOib = await admin
      .post(`${API}/platform/venues`)
      .set(browser)
      .send({ name: 'Krivi OIB', ownerEmail: 'o@example.test', oib: '12345678901' });
    expect(invalidOib.status).toBe(422);
    const after = await t.db.owner.query<{ n: string }>(`SELECT count(*) AS n FROM venues`);
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });

  it('lists venues with basic data and what setting them up needs only, and validates paging', async () => {
    const response = await admin.get(`${API}/platform/venues?limit=2&offset=0`);
    expect(response.status).toBe(200);
    expect(response.body).toHaveLength(2);
    // A-188: live tables and a published plan for the console; nothing of its business.
    expect(Object.keys(response.body[0]).sort()).toEqual([
      'city',
      'createdAt',
      'hasPublishedPlan',
      'id',
      'legalName',
      'name',
      'status',
      'tableCount',
    ]);
    const all = await admin.get(`${API}/platform/venues`);
    expect((all.body as { id: string }[]).map((row) => row.id)).toEqual(
      expect.arrayContaining([a.venueId, b.venueId]),
    );

    for (const query of [
      'limit=0',
      'limit=101',
      'offset=-1',
      'limit=abc',
      'page=2',
      `q=${'x'.repeat(81)}`,
    ]) {
      expect((await admin.get(`${API}/platform/venues?${query}`)).status, query).toBe(422);
    }
  });
});
