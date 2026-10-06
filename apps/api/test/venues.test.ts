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
  tokenFromLastEmail,
} from './support/harness.ts';

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let owner: supertest.Agent;
let manager: supertest.Agent;
let waiter: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'venues' });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  owner = await signIn(t, a.owner.email);
  manager = await signIn(t, a.manager.email);
  waiter = await signIn(t, a.waiter.email);
});

afterAll(async () => {
  await t.close();
});

const patchVenue = (agent: supertest.Agent, body: Record<string, unknown>, venueId = a.venueId) =>
  agent.patch(`${API}/venues/${venueId}`).set(browser).send(body);

describe('GET /venues', () => {
  it('lists exactly the venues the user is an active member of', async () => {
    const response = await owner.get(`${API}/venues`);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject([{ venueId: a.venueId, venueName: 'Venue A', role: 'OWNER' }]);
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
    for (const agent of [owner, manager, waiter]) {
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
    for (const id of [b.venueId, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07', 'not-a-uuid', "1' OR '1'='1"]) {
      const response = await owner.get(`${API}/venues/${encodeURIComponent(id)}`);
      expect(response.status, id).toBe(404);
      expect(response.body.error.code).toBe('NOT_FOUND');
    }
  });
});

describe('PATCH /venues/:venueId', () => {
  it('a manager updates operational settings; the audit row holds exactly what changed', async () => {
    const response = await patchVenue(manager, {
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

    const audit = await t.db.owner.query<{ action: string; before: unknown; after: unknown; actor_user_id: string }>(
      `SELECT action, before, after, actor_user_id FROM audit_logs WHERE entity_type = 'venue' AND entity_id = $1`,
      [a.venueId],
    );
    expect(audit.rows).toEqual([
      {
        action: 'venue.updated',
        before: { name: 'Venue A', acceptanceMode: 'MANUAL', guestSessionTtlMinutes: 180 },
        after: { name: 'Kafić Novi', acceptanceMode: 'AUTO', guestSessionTtlMinutes: 120 },
        actor_user_id: a.manager.id,
      },
    ]);
  });

  it('a change that changes nothing bumps no version and writes no audit row', async () => {
    const before = (await owner.get(`${API}/venues/${a.venueId}`)).body as { version: number; name: string };
    const response = await patchVenue(owner, { name: before.name });
    expect(response.status).toBe(200);
    expect(response.body.version).toBe(before.version);
    const audit = await t.db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM audit_logs WHERE entity_type = 'venue' AND entity_id = $1`,
      [a.venueId],
    );
    expect(audit.rows[0]?.n).toBe('1');
  });

  it('legal identity (legal name, OIB) is owner-only', async () => {
    const asManager = await patchVenue(manager, { legalName: 'Lažno d.o.o.' });
    expect(asManager.status).toBe(403);
    expect(asManager.body.error.details).toEqual({ required_permission: 'venue.update_legal' });
    // A mixed request is refused as a whole: the harmless field is not applied either.
    const mixed = await patchVenue(manager, { city: 'Split', oib: '18683136487' });
    expect(mixed.status).toBe(403);
    expect((await owner.get(`${API}/venues/${a.venueId}`)).body.city).toBeNull();

    const asOwner = await patchVenue(owner, { legalName: 'Demo ugostiteljstvo d.o.o.', oib: '18683136487' });
    expect(asOwner.status).toBe(200);
    expect(asOwner.body).toMatchObject({ legalName: 'Demo ugostiteljstvo d.o.o.', oib: '18683136487' });
    const audit = await t.db.owner.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE entity_type = 'venue' AND entity_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [a.venueId],
    );
    expect(audit.rows[0]?.action).toBe('venue.legal_updated');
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
    expect((await patchVenue(owner, body)).status).toBe(422);
  });

  it.each([{ status: 'ARCHIVED' }, { currency: 'USD' }, { country: 'DE' }, { id: 'x' }, { version: 99 }, { createdAt: 'now' }])(
    'refuses to accept the platform-controlled field %j',
    async (body) => {
      const response = await patchVenue(owner, { name: 'Still Valid', ...body });
      expect(response.status).toBe(422);
      const venue = (await owner.get(`${API}/venues/${a.venueId}`)).body as { status: string; currency: string; country: string };
      expect(venue).toMatchObject({ status: 'ACTIVE', currency: 'EUR', country: 'HR' });
    },
  );

  it('cannot update another venue', async () => {
    const response = await patchVenue(owner, { name: 'Taken Over' }, b.venueId);
    expect(response.status).toBe(404);
    const row = await t.db.owner.query<{ name: string }>(`SELECT name FROM venues WHERE id = $1`, [b.venueId]);
    expect(row.rows[0]?.name).toBe('Venue B');
  });

  it('two simultaneous updates both apply and the version advances by two', async () => {
    const before = (await owner.get(`${API}/venues/${a.venueId}`)).body as { version: number };
    const [first, second] = await Promise.all([
      patchVenue(owner, { address: 'Ilica 1' }),
      patchVenue(manager, { contactPhone: '+385 1 234 5678' }),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const after = (await owner.get(`${API}/venues/${a.venueId}`)).body as Record<string, unknown>;
    expect(after).toMatchObject({ address: 'Ilica 1', contactPhone: '+385 1 234 5678', version: before.version + 2 });
  });
});

describe('a venue that is not ACTIVE', () => {
  it('members get 403 with a reason, strangers still get 404', async () => {
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [b.venueId]);
    try {
      const ownerB = await signIn(t, b.owner.email);
      const member = await ownerB.get(`${API}/venues/${b.venueId}`);
      expect(member.status).toBe(403);
      expect(member.body.error).toMatchObject({ code: 'FORBIDDEN', details: { reason: 'venue_inactive' } });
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
    const user = await createUser(t, 'platform@example.test', 'Platform Admin', { platformAdmin: true });
    adminId = user.id;
    admin = await signIn(t, user.email);
  });

  it('only a platform administrator can create or list venues', async () => {
    for (const agent of [owner, manager, waiter]) {
      expect((await agent.get(`${API}/platform/venues`)).status).toBe(403);
      const response = await agent.post(`${API}/platform/venues`).set(browser).send({ name: 'X', ownerEmail: 'x@example.test' });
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
      ownerInvitation: { id: expect.any(String), email: 'novi.vlasnik@example.test', expiresAt: expect.any(String) },
    });
    const venueId = response.body.id as string;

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
    const audit = await t.db.owner.query<{ action: string; actor_type: string; actor_user_id: string }>(
      `SELECT action, actor_type, actor_user_id FROM audit_logs WHERE venue_id = $1`,
      [venueId],
    );
    expect(audit.rows).toEqual([{ action: 'venue.created', actor_type: 'PLATFORM', actor_user_id: adminId }]);

    // The invited person becomes the OWNER.
    await t.drain();
    const token = tokenFromLastEmail(t, 'novi.vlasnik@example.test');
    const accepted = await t
      .request()
      .post(`${API}/auth/invitations/accept`)
      .set(browser)
      .send({ token, name: 'Novi Vlasnik', password: PASSWORD });
    expect(accepted.status).toBe(200);
    expect(accepted.body.memberships).toMatchObject([{ venueId, role: 'OWNER' }]);

    // The platform administrator has NO access to the venue they created.
    expect((await admin.get(`${API}/venues/${venueId}`)).status).toBe(404);
    expect((await admin.get(`${API}/venues/${venueId}/members`)).status).toBe(404);
    expect((await admin.get(`${API}/venues`)).body).toEqual([]);
  });

  it('a failed creation leaves nothing behind', async () => {
    const before = await t.db.owner.query<{ n: string }>(`SELECT count(*) AS n FROM venues`);
    const response = await admin.post(`${API}/platform/venues`).set(browser).send({ name: 'Bez vlasnika' });
    expect(response.status).toBe(422);
    const invalidOib = await admin
      .post(`${API}/platform/venues`)
      .set(browser)
      .send({ name: 'Krivi OIB', ownerEmail: 'o@example.test', oib: '12345678901' });
    expect(invalidOib.status).toBe(422);
    const after = await t.db.owner.query<{ n: string }>(`SELECT count(*) AS n FROM venues`);
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });

  it('lists venues with basic data only, and validates paging', async () => {
    const response = await admin.get(`${API}/platform/venues?limit=2&offset=0`);
    expect(response.status).toBe(200);
    expect(response.body).toHaveLength(2);
    expect(Object.keys(response.body[0]).sort()).toEqual(['city', 'created_at', 'id', 'legal_name', 'name', 'status']);
    const all = await admin.get(`${API}/platform/venues`);
    expect((all.body as { id: string }[]).map((row) => row.id)).toEqual(expect.arrayContaining([a.venueId, b.venueId]));

    for (const query of ['limit=0', 'limit=101', 'offset=-1', 'limit=abc', 'page=2']) {
      expect((await admin.get(`${API}/platform/venues?${query}`)).status, query).toBe(422);
    }
  });
});
