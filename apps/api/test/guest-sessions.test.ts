import { Writable } from 'node:stream';
import { insertOrder, transitionOrder } from '@tableflow/database/testing';
import supertest from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.factory.ts';
import { AppError } from '../src/common/errors/app-error.ts';
import { sha256Hex } from '../src/common/security/tokens.ts';
import { createLogger } from '../src/infra/logging/logger.ts';
import { MemoryRateLimiter } from '../src/infra/rate-limit/memory-rate-limiter.ts';
import type { RateLimiter } from '../src/infra/rate-limit/rate-limiter.ts';
import { GuestSessionService } from '../src/modules/guest/guest-session.service.ts';
import {
  API,
  PASSWORD,
  type CreatedTable,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTable,
  appInHooks,
  createTestApp,
  createVenue,
  deleteTable,
  expectedIpHash,
  guestCookieOf,
  revokeQr,
  rotateQr,
  scan,
  setTableOrdering,
  sessionCookieOf,
  setCookieHeader,
  signIn,
  tokenOfQrUrl,
  waitForBlockedStatement,
} from './support/harness.ts';

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let admin: supertest.Agent;
let otherAdmin: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'guest_sessions' });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  admin = await signIn(t, a.platform.email);
  otherAdmin = await signIn(t, b.platform.email);
});

// A platform administrator's session ends after 30 idle minutes (A-214), and
// these tests move the clock by hours: each starts signed in afresh.
beforeEach(async () => {
  admin = await signIn(t, a.platform.email);
});

afterAll(async () => {
  await t.close();
});

const current = (agent: supertest.Agent) => agent.get(`${API}/guest/session`);
const patchTable = async (
  table: CreatedTable,
  body: Record<string, unknown>,
  agent = admin,
  venueId = a.venueId,
) => {
  const url = `${API}/venues/${venueId}/tables/${table.id}`;
  const etag = (await agent.get(url)).headers.etag ?? '';
  const response = await agent.patch(url).set(browser).set('If-Match', etag).send(body);
  expect(response.status).toBe(200);
};
const sessionsOf = async (table: CreatedTable) =>
  (
    await t.db.owner.query<{
      id: string;
      token_hash: string;
      status: string;
      ip_hash: string | null;
      qr_code_id: string;
      venue_id: string;
      ttl_minutes: number;
    }>(
      `SELECT id, token_hash, status, ip_hash, qr_code_id, venue_id,
              round(extract(epoch FROM expires_at - created_at) / 60)::int AS ttl_minutes
         FROM guest_sessions WHERE table_id = $1 ORDER BY id`,
      [table.id],
    )
  ).rows;

/** An error body without the per-request id, for comparing responses. */
const comparable = (response: supertest.Response) => {
  const { request_id: _ignored, ...error } = (response.body as { error: Record<string, unknown> })
    .error;
  return { status: response.status, error, cookie: response.headers['set-cookie'] };
};

describe('POST /guest/sessions', () => {
  it('starts a session from a scanned token and says where the guest is, without any id', async () => {
    const table = await createTable(admin, a.venueId, { number: '7', name: 'Kod prozora' });
    const response = await scan(t, table.token);
    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      venue: { name: 'Venue A', currency: 'EUR' },
      table: { number: '7', name: 'Kod prozora' },
      expiresAt: expect.any(String) as string,
      orderingEnabled: true,
      // A-213 B15: off by default, nothing asked.
      location: { required: false, outcome: null },
    });
    // Nothing a guest could later send back as an "authority".
    expect(JSON.stringify(response.body)).not.toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
    );
    expect(JSON.stringify(response.body)).not.toContain(table.token);
  });

  it('sets an HttpOnly, SameSite=Lax, host-only cookie that expires with the session', async () => {
    const table = await createTable(admin, a.venueId);
    const response = await scan(t, table.token);
    const header = setCookieHeader(response);
    expect(header).toMatch(/^tf_guest=[A-Za-z0-9_-]{43};/);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Path=/');
    expect(header).not.toContain('Domain=');
    expect(header).not.toContain('Secure'); // APP_ENV=test; staging and production add it
    const expires = new Date(/Expires=([^;]+)/.exec(header)?.[1] ?? '').getTime();
    const sessionEnd = new Date((response.body as { expiresAt: string }).expiresAt).getTime();
    expect(Math.abs(expires - sessionEnd)).toBeLessThan(1000);
    // It is a different cookie from the staff one, and no staff cookie is set.
    expect(sessionCookieOf(response)).toBeUndefined();
    expect(guestCookieOf(response)).not.toBe(table.token);
  });

  it('stores only the SHA-256 of the cookie and the IP as an HMAC; the TTL comes from the venue', async () => {
    const table = await createTable(admin, a.venueId);
    const response = await scan(t, table.token);
    const cookie = guestCookieOf(response) ?? '';
    const rows = await sessionsOf(table);
    expect(rows).toEqual([
      {
        id: expect.any(String) as string,
        token_hash: sha256Hex(cookie),
        status: 'ACTIVE',
        ip_hash: expectedIpHash('127.0.0.1'),
        qr_code_id: table.qrCodeId,
        venue_id: a.venueId,
        ttl_minutes: 180,
      },
    ]);
    const dump = await t.db.owner.query<{ dump: string }>(
      `SELECT coalesce(json_agg(s), '[]')::text AS dump FROM guest_sessions s`,
    );
    expect(dump.rows[0]?.dump).not.toContain(cookie);
    expect(dump.rows[0]?.dump).not.toContain('127.0.0.1');
  });

  it('uses the venue setting for the session length', async () => {
    const etag = (await otherAdmin.get(`${API}/venues/${b.venueId}`)).headers.etag ?? '';
    await otherAdmin
      .patch(`${API}/venues/${b.venueId}`)
      .set(browser)
      .set('If-Match', etag)
      .send({ guestSessionTtlMinutes: 30 });
    const table = await createTable(otherAdmin, b.venueId);
    expect((await scan(t, table.token)).status).toBe(201);
    expect((await sessionsOf(table))[0]?.ttl_minutes).toBe(30);
  });

  it('scanning the same code again reuses the session instead of minting another', async () => {
    const table = await createTable(admin, a.venueId);
    const guest = t.request();
    const first = await scan(t, table.token, guest);
    const again = await scan(t, table.token, guest);
    expect(again.status).toBe(200);
    expect(again.headers['set-cookie']).toBeUndefined();
    expect(again.body).toEqual(first.body);
    expect(await sessionsOf(table)).toHaveLength(1);
  });

  it('scanning another table asks first (409 other_table); confirmed, it moves the guest there', async () => {
    const first = await createTable(admin, a.venueId, { number: 'First' });
    const second = await createTable(admin, a.venueId, { number: 'Second' });
    const guest = t.request();
    const atFirst = await scan(t, first.token, guest);
    const asked = await scan(t, second.token, guest);
    expect(asked.status).toBe(409);
    expect(asked.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'other_table', currentTable: 'First', scannedTable: 'Second' },
    });
    expect(asked.headers['set-cookie']).toBeUndefined();
    expect((await current(guest)).body.table.number).toBe('First');
    expect(await sessionsOf(second)).toHaveLength(0);

    const moved = await guest
      .post(`${API}/guest/sessions`)
      .set(browser)
      .send({ token: second.token, switchTable: true });
    expect(moved.status).toBe(201);
    expect(guestCookieOf(moved)).not.toBe(guestCookieOf(atFirst));
    expect((await current(guest)).body.table.number).toBe('Second');
    expect(await sessionsOf(first)).toHaveLength(1);
    expect(await sessionsOf(second)).toHaveLength(1);
    // Another venue's table is "another table" too.
    const elsewhere = await createVenue(t, 'Elsewhere');
    const elsewhereAdmin = await signIn(t, elsewhere.platform.email);
    const far = await createTable(elsewhereAdmin, elsewhere.venueId);
    expect((await scan(t, far.token, guest)).status).toBe(409);
    // A browser without a session is never asked.
    expect((await scan(t, far.token)).status).toBe(201);
  });

  it('two guests at one table have independent sessions', async () => {
    const table = await createTable(admin, a.venueId);
    const ana = t.request();
    const ivan = t.request();
    const anaScan = await scan(t, table.token, ana);
    const ivanScan = await scan(t, table.token, ivan);
    expect(guestCookieOf(anaScan)).not.toBe(guestCookieOf(ivanScan));
    const rows = await sessionsOf(table);
    expect(rows).toHaveLength(2);

    await t.db.owner.query(`UPDATE guest_sessions SET status = 'REVOKED' WHERE token_hash = $1`, [
      sha256Hex(guestCookieOf(anaScan) ?? ''),
    ]);
    expect((await current(ana)).status).toBe(401);
    expect((await current(ivan)).status).toBe(200);
  });

  it.each([
    {},
    { token: '' },
    { token: 'too-short' },
    { token: 'a'.repeat(44) },
    { token: 'a'.repeat(43), tableId: '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07' },
    { token: 'a'.repeat(43), venueId: '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07' },
    { tableId: '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07' },
  ])('rejects the malformed body %j: a guest sends a token and nothing else', async (body) => {
    const response = await t.request().post(`${API}/guest/sessions`).set(browser).send(body);
    expect(response.status).toBe(422);
    expect(response.headers['set-cookie']).toBeUndefined();
  });
});

describe('no enumeration: every unusable code gets the same answer', () => {
  it('unknown, rotated, revoked, inactive table, deleted table, suspended venue', async () => {
    const rotated = await createTable(admin, a.venueId);
    expect((await rotateQr(admin, a.venueId, rotated.id)).status).toBe(201);
    const revoked = await createTable(admin, a.venueId);
    expect((await revokeQr(admin, a.venueId, revoked.id)).status).toBe(204);
    const inactive = await createTable(admin, a.venueId, { active: false });
    const deleted = await createTable(admin, a.venueId);
    expect((await deleteTable(admin, a.venueId, deleted.id)).status).toBe(204);
    const c = await createVenue(t, 'Suspended');
    const suspended = await createTable(await signIn(t, c.platform.email), c.venueId);
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [c.venueId]);
    // A staff session token and a guest session token are not QR tokens either.
    const staffToken = sessionCookieOf(
      await t
        .request()
        .post(`${API}/auth/login`)
        .set(browser)
        .send({ email: a.waiter.email, password: PASSWORD }),
    );
    const live = await createTable(admin, a.venueId);
    const guestToken = guestCookieOf(await scan(t, live.token));

    const answers = [];
    for (const token of [
      'N'.repeat(43), // never existed
      rotated.token,
      revoked.token,
      inactive.token,
      deleted.token,
      suspended.token,
      staffToken ?? '',
      guestToken ?? '',
    ]) {
      answers.push(comparable(await scan(t, token)));
    }
    expect(answers[0]).toEqual({
      status: 404,
      error: { code: 'QR_INVALID', message: expect.any(String) as string, details: {} },
      cookie: undefined,
    });
    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });

  it('a deleted table is refused even if its code were somehow still ACTIVE (defence in depth)', async () => {
    // Deleting through the API revokes the code. Here the row is marked deleted
    // behind the API's back, leaving an ACTIVE code that points at a dead table.
    const table = await createTable(admin, a.venueId);
    const guest = t.request();
    expect((await scan(t, table.token, guest)).status).toBe(201);
    await t.db.owner.query(`UPDATE tables SET deleted_at = now() WHERE id = $1`, [table.id]);
    const response = await scan(t, table.token);
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('QR_INVALID');
    expect((await current(guest)).status).toBe(401);
  });

  it('an inactive table works again when it is reactivated', async () => {
    const table = await createTable(admin, a.venueId, { active: false });
    expect((await scan(t, table.token)).status).toBe(404);
    await patchTable(table, { active: true });
    expect((await scan(t, table.token)).status).toBe(201);
  });
});

describe('ordering paused on a table', () => {
  it('a new scan is told so (the holder of a valid code is not lied to); no session is created', async () => {
    const table = await createTable(admin, a.venueId, { orderingEnabled: false });
    const response = await scan(t, table.token);
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ORDERING_PAUSED');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(await sessionsOf(table)).toHaveLength(0);
  });

  it('a guest already seated keeps the session and sees that ordering is paused', async () => {
    const table = await createTable(admin, a.venueId);
    const guest = t.request();
    await scan(t, table.token, guest);
    const waiter = await signIn(t, a.waiter.email);
    expect((await setTableOrdering(waiter, a.venueId, table.id, false)).status).toBe(200);
    const paused = await current(guest);
    expect(paused.status).toBe(200);
    expect(paused.body.orderingEnabled).toBe(false);
    expect((await setTableOrdering(waiter, a.venueId, table.id, true)).status).toBe(200);
    expect((await current(guest)).body.orderingEnabled).toBe(true);
  });
});

describe('GET /guest/session', () => {
  it('needs a guest session: no cookie, a garbage cookie and a staff cookie are all refused', async () => {
    const none = await t.request().get(`${API}/guest/session`);
    expect(none.status).toBe(401);
    expect(none.body.error.code).toBe('UNAUTHENTICATED');

    for (const value of ['garbage', 'G'.repeat(43), '', `${'a'.repeat(42)}%00`]) {
      const response = await t
        .request()
        .get(`${API}/guest/session`)
        .set('Cookie', `tf_guest=${value}`);
      expect(response.status, value).toBe(401);
      expect(response.body.error.code, value).toBe('UNAUTHENTICATED');
    }

    // A waiter is not a guest, and a staff token in the guest cookie is nothing.
    const waiter = await signIn(t, a.waiter.email);
    expect((await current(waiter)).status).toBe(401);
    const login = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: a.waiter.email, password: PASSWORD });
    const asGuestCookie = await t
      .request()
      .get(`${API}/guest/session`)
      .set('Cookie', `tf_guest=${sessionCookieOf(login) ?? ''}`);
    expect(asGuestCookie.status).toBe(401);
  });

  it('a guest cookie in the STAFF cookie opens nothing', async () => {
    const table = await createTable(admin, a.venueId);
    const cookie = guestCookieOf(await scan(t, table.token)) ?? '';
    for (const path of [
      '/auth/me',
      '/venues',
      `/venues/${a.venueId}`,
      `/venues/${a.venueId}/tables`,
    ]) {
      const response = await t.request().get(`${API}${path}`).set('Cookie', `tf_session=${cookie}`);
      expect(response.status, path).toBe(401);
    }
  });

  it('shows the guest their own table, whatever else exists', async () => {
    const mine = await createTable(admin, a.venueId, { number: 'Mine' });
    await createTable(admin, a.venueId, { number: 'Other' });
    await createTable(otherAdmin, b.venueId, { number: 'Mine' });
    const guest = t.request();
    await scan(t, mine.token, guest);
    const response = await current(guest);
    expect(response.body).toMatchObject({
      venue: { name: 'Venue A' },
      table: { number: 'Mine' },
    });
    // No query parameter, header or body can point the session somewhere else.
    const probing = await guest
      .get(`${API}/guest/session?tableId=${a.secondTableId}&venueId=${b.venueId}`)
      .set('X-Venue-Id', b.venueId);
    expect(probing.body).toEqual(response.body);
  });
});

describe('session lifetime', () => {
  it('ends after the venue TTL (SESSION_EXPIRED, cookie cleared) and activity does not extend it', async () => {
    const table = await createTable(admin, a.venueId);
    const guest = t.request();
    const started = await scan(t, table.token, guest);
    const expiresAt = (started.body as { expiresAt: string }).expiresAt;

    // Active the whole time (within the 10 idle minutes, A-213): every 5 minutes
    // for almost three hours.
    for (let minutes = 5; minutes < 180; minutes += 5) {
      t.clock.advanceMinutes(5);
      const response = await current(guest);
      expect(response.status, `after ${String(minutes)} minutes`).toBe(200);
      expect(response.body.expiresAt).toBe(expiresAt);
    }
    t.clock.advanceMinutes(6);
    const expired = await current(guest);
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('SESSION_EXPIRED');
    expect(String(expired.headers['set-cookie'])).toMatch(/tf_guest=;/);

    // The guest scans again and gets a NEW session.
    const again = await scan(t, table.token, guest);
    expect(again.status).toBe(201);
    expect(await sessionsOf(table)).toHaveLength(2);
  });

  it('writes last_seen_at at most once a minute (A-212 D: the idle limit is measured from it)', async () => {
    const table = await createTable(admin, a.venueId);
    const guest = t.request();
    await scan(t, table.token, guest);
    const lastSeen = async () =>
      (
        await t.db.owner.query<{ last_seen_at: Date }>(
          `SELECT last_seen_at FROM guest_sessions WHERE table_id = $1`,
          [table.id],
        )
      ).rows[0]?.last_seen_at.getTime();
    const initial = await lastSeen();
    t.clock.advance(50_000);
    await current(guest);
    expect(await lastSeen()).toBe(initial);
    t.clock.advance(20_000);
    await current(guest);
    expect(await lastSeen()).toBeGreaterThanOrEqual((initial ?? 0) + 70_000);
  });

  it('deactivating the table suspends its sessions; a suspended venue ends them', async () => {
    const table = await createTable(admin, a.venueId);
    const guest = t.request();
    const cookie = guestCookieOf(await scan(t, table.token, guest)) ?? '';
    const withCookie = () =>
      t.request().get(`${API}/guest/session`).set('Cookie', `tf_guest=${cookie}`);

    await patchTable(table, { active: false });
    const whileInactive = await current(guest);
    expect(whileInactive.status).toBe(401);
    expect(whileInactive.body.error.code).toBe('SESSION_EXPIRED');
    expect((await withCookie()).status).toBe(401);

    // Reactivated within the session's lifetime: the session is usable again.
    // (The browser dropped the cookie when it was refused, so the guest scans
    // again in practice; the session row itself was never ended.)
    await patchTable(table, { active: true });
    expect((await withCookie()).status).toBe(200);

    const c = await createVenue(t, 'Closing');
    const closingAdmin = await signIn(t, c.platform.email);
    const theirTable = await createTable(closingAdmin, c.venueId);
    const theirGuest = t.request();
    await scan(t, theirTable.token, theirGuest);
    expect((await current(theirGuest)).status).toBe(200);
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [c.venueId]);
    expect((await current(theirGuest)).status).toBe(401);
  });
});

describe('live sessions per code are bounded in the database (whatever the rate limiter does)', () => {
  // Small caps, and a trusted proxy so that tests can come from different addresses.
  let capped: TestApp;
  let venue: VenueWithUsers;
  let staff: supertest.Agent;

  beforeAll(async () => {
    capped = await createTestApp({
      database: 'guest_caps',
      env: {
        TRUST_PROXY_HOPS: '1',
        GUEST_SESSIONS_PER_CODE_MAX: '6',
        GUEST_SESSIONS_PER_CODE_AND_IP_MAX: '3',
      },
    });
    venue = await createVenue(capped, 'A');
    staff = await signIn(capped, venue.platform.email);
  });

  // Each test starts with the platform administrator signed in afresh (A-214).
  beforeEach(async () => {
    staff = await signIn(capped, venue.platform.email);
  });

  afterAll(async () => {
    await capped.close();
  });

  /** A scan from a given client address. Each scan is one second after the previous one. */
  const scanFrom = async (ip: string, token: string) => {
    capped.clock.advance(1000);
    const agent = capped.request();
    const response = await agent
      .post(`${API}/guest/sessions`)
      .set(browser)
      .set('X-Forwarded-For', ip)
      .send({ token });
    return { agent, response, ip };
  };
  const alive = async (guest: { agent: supertest.Agent; ip: string }) =>
    (await guest.agent.get(`${API}/guest/session`).set('X-Forwarded-For', guest.ip)).status === 200;
  const liveCount = async (table: CreatedTable) =>
    Number(
      (
        await capped.db.owner.query<{ n: string }>(
          `SELECT count(*) AS n FROM guest_sessions WHERE table_id = $1 AND status = 'ACTIVE'`,
          [table.id],
        )
      ).rows[0]?.n,
    );

  it('one address at one code: a new session ends the stalest one of that address, and nobody is turned away', async () => {
    const table = await createTable(staff, venue.venueId);
    const first = await scanFrom('198.51.100.1', table.token);
    const second = await scanFrom('198.51.100.1', table.token);
    const third = await scanFrom('198.51.100.1', table.token);
    expect([first, second, third].map((guest) => guest.response.status)).toEqual([201, 201, 201]);

    const fourth = await scanFrom('198.51.100.1', table.token);
    expect(fourth.response.status).toBe(201); // not refused: the table is never locked
    const ended = await first.agent
      .get(`${API}/guest/session`)
      .set('X-Forwarded-For', '198.51.100.1');
    expect(ended.status).toBe(401);
    expect(ended.body.error.code).toBe('SESSION_EXPIRED');
    expect(await alive(second)).toBe(true);
    expect(await alive(third)).toBe(true);
    expect(await alive(fourth)).toBe(true);
    expect(await liveCount(table)).toBe(3);
  });

  it('a phone that keeps scanning one code only ever replaces its own sessions', async () => {
    const table = await createTable(staff, venue.venueId);
    const realGuest = await scanFrom('203.0.113.50', table.token);
    for (let attempt = 1; attempt <= 15; attempt += 1) {
      expect((await scanFrom('198.51.100.66', table.token)).response.status).toBe(201);
    }
    expect(await alive(realGuest)).toBe(true);
    expect(await liveCount(table)).toBe(4); // 3 of the scanner + the real guest
  });

  it('the code as a whole: beyond the cap the stalest session overall makes room', async () => {
    const table = await createTable(staff, venue.venueId);
    const guests = [];
    for (let n = 1; n <= 6; n += 1) {
      guests.push(await scanFrom(`203.0.113.${String(n)}`, table.token));
    }
    expect(await liveCount(table)).toBe(6);

    const seventh = await scanFrom('203.0.113.7', table.token);
    expect(seventh.response.status).toBe(201);
    expect(await liveCount(table)).toBe(6);
    expect(await alive(guests[0] ?? seventh)).toBe(false); // the stalest
    for (const guest of guests.slice(1)) expect(await alive(guest)).toBe(true);
  });

  it('"stalest" means least recently seen, not oldest', async () => {
    const table = await createTable(staff, venue.venueId);
    const early = await scanFrom('198.51.100.9', table.token);
    const middle = await scanFrom('198.51.100.9', table.token);
    const late = await scanFrom('198.51.100.9', table.token);
    // The first guest comes back after a while and is active again.
    capped.clock.advanceMinutes(6);
    expect(await alive(early)).toBe(true);

    await scanFrom('198.51.100.9', table.token);
    expect(await alive(early)).toBe(true);
    expect(await alive(middle)).toBe(false);
    expect(await alive(late)).toBe(true);
  });

  it('a session with an order that is not finished is never ended to make room', async () => {
    const table = await createTable(staff, venue.venueId);
    const withOrder = await scanFrom('198.51.100.20', table.token);
    const sessionId = (
      await capped.db.owner.query<{ id: string }>(
        `SELECT id FROM guest_sessions WHERE table_id = $1`,
        [table.id],
      )
    ).rows[0]?.id;
    const order = await insertOrder(capped.db.owner, venue, {
      tableId: table.id,
      ...(sessionId === undefined ? {} : { guestSessionId: sessionId }),
    });
    const others = [
      await scanFrom('198.51.100.20', table.token),
      await scanFrom('198.51.100.20', table.token),
    ];

    // The address is at its cap; the stalest session has an open order, so the next stalest goes.
    expect((await scanFrom('198.51.100.20', table.token)).response.status).toBe(201);
    expect(await alive(withOrder)).toBe(true);
    expect(await alive(others[0] ?? withOrder)).toBe(false);

    // If every session of the address has an open order, the scan is refused rather than ending one.
    const live = await capped.db.owner.query<{ id: string }>(
      `SELECT id FROM guest_sessions WHERE table_id = $1 AND status = 'ACTIVE' AND id <> $2`,
      [table.id, sessionId],
    );
    for (const row of live.rows) {
      await insertOrder(capped.db.owner, venue, { tableId: table.id, guestSessionId: row.id });
    }
    const refused = await scanFrom('198.51.100.20', table.token);
    expect(refused.response.status).toBe(429);
    expect(refused.response.body.error).toMatchObject({
      code: 'RATE_LIMITED',
      details: { reason: 'table_session_limit' },
    });
    expect(refused.response.headers['set-cookie']).toBeUndefined();
    expect(Number(refused.response.headers['retry-after'])).toBeGreaterThan(0);
    // Another address still gets in, and so does this one once an order is finished.
    expect((await scanFrom('198.51.100.21', table.token)).response.status).toBe(201);
    expect(
      await transitionOrder(capped.db.owner, order.orderId, 'PENDING', 'CANCELLED', 0, null),
    ).toBe(1);
    expect((await scanFrom('198.51.100.20', table.token)).response.status).toBe(201);
    expect(await alive(withOrder)).toBe(false);
  });

  it('an accepted order holds its session until it is delivered ("Dovršeno", A-212 C)', async () => {
    const table = await createTable(staff, venue.venueId);
    const withOrder = await scanFrom('198.51.100.30', table.token);
    const sessionId = (
      await capped.db.owner.query<{ id: string }>(
        `SELECT id FROM guest_sessions WHERE table_id = $1`,
        [table.id],
      )
    ).rows[0]?.id;
    const order = await insertOrder(capped.db.owner, venue, {
      tableId: table.id,
      ...(sessionId === undefined ? {} : { guestSessionId: sessionId }),
    });
    expect(await transitionOrder(capped.db.owner, order.orderId, 'PENDING', 'CONFIRMED', 0)).toBe(
      1,
    );
    await capped.db.owner.query(
      'UPDATE orders SET acknowledged_at = now(), version = version + 1 WHERE id = $1',
      [order.orderId],
    );
    await scanFrom('198.51.100.30', table.token);
    await scanFrom('198.51.100.30', table.token);
    // At the cap: the accepted order still counts, so the next stalest goes.
    await scanFrom('198.51.100.30', table.token);
    expect(await alive(withOrder)).toBe(true);

    // However long it waits (there is no 15-minute rule any more). Read in the
    // database: asking the API would be the guest's activity.
    const status = async () =>
      (
        await capped.db.owner.query<{ status: string }>(
          'SELECT status FROM guest_sessions WHERE id = $1',
          [sessionId],
        )
      ).rows[0]?.status;
    capped.clock.advanceMinutes(60);
    await scanFrom('198.51.100.30', table.token);
    expect(await status()).toBe('ACTIVE');

    // Delivered: it no longer counts, and this session is the stalest.
    expect(await transitionOrder(capped.db.owner, order.orderId, 'CONFIRMED', 'DELIVERED', 2)).toBe(
      1,
    );
    await scanFrom('198.51.100.30', table.token);
    expect(await status()).not.toBe('ACTIVE');
    expect(await alive(withOrder)).toBe(false);
  });

  it('a burst of 30 simultaneous scans from one address leaves exactly the cap alive', async () => {
    const table = await createTable(staff, venue.venueId);
    const responses = await Promise.all(
      Array.from({ length: 30 }, () =>
        capped
          .request()
          .post(`${API}/guest/sessions`)
          .set(browser)
          .set('X-Forwarded-For', '198.51.100.77')
          .send({ token: table.token }),
      ),
    );
    // The bound is the point. The scans queue on one row with 10 connections, so
    // under load some wait over 2 s for a connection and are told to try again
    // (Prisma's P2028, a real-time limit): that is an answer, never a session too many.
    for (const response of responses) {
      if (response.status === 201) continue;
      expect(response.status).toBe(409);
      expect(response.body.error.details).toEqual({ reason: 'busy_try_again' });
      expect(response.headers['retry-after']).toBe('1');
    }
    expect(await liveCount(table)).toBe(3);
  });

  it('sessions of a rotated code do not count against the new one', async () => {
    const table = await createTable(staff, venue.venueId);
    for (let n = 1; n <= 6; n += 1) await scanFrom(`203.0.113.${String(100 + n)}`, table.token);
    const rotated = await rotateQr(staff, venue.venueId, table.id);
    const newToken = tokenOfQrUrl((rotated.body as { url: string }).url);
    const guests = [];
    for (let n = 1; n <= 6; n += 1) {
      guests.push(await scanFrom(`203.0.113.${String(200 + n)}`, newToken));
    }
    for (const guest of guests) expect(await alive(guest)).toBe(true);
  });

  it('addresses in one IPv6 /64 are one address', async () => {
    const table = await createTable(staff, venue.venueId);
    const guests = [];
    for (const host of ['1', '2', 'aaaa:bbbb', 'ffff']) {
      guests.push(await scanFrom(`2001:db8:77:1::${host}`, table.token));
    }
    expect(await liveCount(table)).toBe(3);
    expect(await alive(guests[0] ?? guests[3]!)).toBe(false);
    // A different /64 is a different network.
    await scanFrom('2001:db8:77:2::1', table.token);
    expect(await liveCount(table)).toBe(4);
  });
});

describe('a scan that loses a race with a rotation creates nothing', () => {
  it('the code is checked again under the table lock', async () => {
    const table = await createTable(admin, a.venueId);
    // Hold the table row: the scan resolves its (still valid) token and then
    // waits for the lock. Meanwhile the code is revoked.
    const blocker = await t.db.owner.connect();
    let pending: Promise<supertest.Response> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT 1 FROM tables WHERE id = $1 FOR UPDATE`, [table.id]);
      pending = scan(t, table.token).then((response) => response);
      await waitForBlockedStatement(t);
      await blocker.query(`UPDATE qr_codes SET status = 'REVOKED' WHERE id = $1`, [table.qrCodeId]);
      await blocker.query('COMMIT');
      const response = await pending;
      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe('QR_INVALID');
      expect(response.headers['set-cookie']).toBeUndefined();
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
      await pending?.catch(() => undefined);
    }
    expect(await sessionsOf(table)).toHaveLength(0);
  });
});

describe('a session that cannot be shown is not handed out', () => {
  it('no cookie is set when the answer fails after the session was created', async () => {
    const table = await createTable(admin, a.venueId);
    const sessions = t.app.get(GuestSessionService);
    const spy = vi.spyOn(sessions, 'view').mockRejectedValueOnce(new AppError('SESSION_EXPIRED'));
    const response = await scan(t, table.token);
    spy.mockRestore();
    expect(response.status).toBe(401);
    expect(response.headers['set-cookie']).toBeUndefined();
  });
});

describe('the guest cookie where the browser can protect it', () => {
  it('is named __Host-tf_guest over HTTPS without a cookie domain, and only that name is read', async () => {
    const origin = 'https://app.tableflow.example';
    const table = await createTable(admin, a.venueId);
    const app = await createApp({
      env: { ...t.env, appEnv: 'staging', secureCookies: true, webOrigin: origin },
      prisma: t.prisma,
      redis: null,
      clock: t.clock,
      emailProvider: t.emails,
      storageProvider: t.storage,
      rateLimiter: new MemoryRateLimiter(t.clock),
      logger: createLogger('silent'),
    });
    await app.listen(0, '127.0.0.1');
    try {
      const agent = supertest.agent(await app.getUrl());
      const scanned = await agent
        .post(`${API}/guest/sessions`)
        .set({ Origin: origin })
        .send({ token: table.token });
      expect(scanned.status).toBe(201);
      const header = setCookieHeader(scanned);
      expect(header).toMatch(/^__Host-tf_guest=[A-Za-z0-9_-]{43};/);
      // What the __Host- prefix requires of the cookie:
      expect(header).toContain('Secure');
      expect(header).toContain('Path=/');
      expect(header).not.toContain('Domain=');
      const value = /^__Host-tf_guest=([^;]+)/.exec(header)?.[1] ?? '';

      const read = (cookie: string) => agent.get(`${API}/guest/session`).set('Cookie', cookie);
      expect((await read(`__Host-tf_guest=${value}`)).status).toBe(200);
      // A cookie a sibling subdomain could have planted is not looked at.
      expect((await read(`tf_guest=${value}`)).status).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('with a cookie domain configured the prefix cannot be used, and is not', async () => {
    const origin = 'https://app.tableflow.example';
    const table = await createTable(admin, a.venueId);
    const app = await createApp({
      env: {
        ...t.env,
        appEnv: 'staging',
        secureCookies: true,
        webOrigin: origin,
        cookieDomain: 'tableflow.example',
      },
      prisma: t.prisma,
      redis: null,
      clock: t.clock,
      emailProvider: t.emails,
      storageProvider: t.storage,
      rateLimiter: new MemoryRateLimiter(t.clock),
      logger: createLogger('silent'),
    });
    await app.listen(0, '127.0.0.1');
    try {
      const scanned = await supertest
        .agent(await app.getUrl())
        .post(`${API}/guest/sessions`)
        .set({ Origin: origin })
        .send({ token: table.token });
      const header = setCookieHeader(scanned);
      expect(header).toMatch(/^tf_guest=/);
      expect(header).toContain('Domain=tableflow.example');
    } finally {
      await app.close();
    }
  });
});

describe('rate limiting of guest endpoints', () => {
  let limited: TestApp;
  let venue: VenueWithUsers;
  let staff: supertest.Agent;

  beforeAll(async () => {
    limited = await createTestApp({
      database: 'guest_rate',
      env: { TRUST_PROXY_HOPS: '1' },
      rateLimits: {
        guestSessionCreatePerCodeAndIp: { limit: 3, windowSeconds: 300 },
        guestSessionCreatePerCode: { limit: 5, windowSeconds: 300 },
        guestSessionCreatePerIp: { limit: 8, windowSeconds: 300 },
        guestReadPerSession: { limit: 4, windowSeconds: 60 },
      },
    });
    venue = await createVenue(limited, 'A');
    staff = await signIn(limited, venue.platform.email);
  });

  afterAll(async () => {
    await limited.close();
  });

  const scanFrom = (ip: string, token: string, agent = limited.request()) =>
    agent.post(`${API}/guest/sessions`).set(browser).set('X-Forwarded-For', ip).send({ token });

  it('one address at one code is limited, with Retry-After; the window ends', async () => {
    limited.limiter.reset();
    const table = await createTable(staff, venue.venueId);
    const other = await createTable(staff, venue.venueId);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect((await scanFrom('198.51.100.1', table.token)).status).toBe(201);
    }
    const refused = await scanFrom('198.51.100.1', table.token);
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(refused.headers['set-cookie']).toBeUndefined();
    // Another table's code has its own counter, also for this address.
    expect((await scanFrom('198.51.100.1', other.token)).status).toBe(201);
    limited.clock.advanceMinutes(6);
    expect((await scanFrom('198.51.100.1', table.token)).status).toBe(201);
  });

  it("a phone hammering one code spends neither the table's budget nor its network's", async () => {
    limited.limiter.reset();
    const table = await createTable(staff, venue.venueId);
    const statuses = [];
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      statuses.push((await scanFrom('198.51.100.66', table.token)).status);
    }
    expect(statuses).toEqual([201, 201, 201, ...Array<number>(17).fill(429)]);

    // The table: its per-code budget is 5 and only 3 were counted, so two more
    // guests from other addresses get in. (Had the 17 refusals counted, nobody would.)
    expect((await scanFrom('203.0.113.1', table.token)).status).toBe(201);
    expect((await scanFrom('203.0.113.2', table.token)).status).toBe(201);
    // ...and then the per-code backstop holds, whatever the address.
    expect((await scanFrom('203.0.113.3', table.token)).status).toBe(429);

    // The network: its budget is 8 and only 3 were counted, so the same
    // address can still scan five other codes.
    for (let n = 1; n <= 5; n += 1) {
      const another = await createTable(staff, venue.venueId);
      expect((await scanFrom('198.51.100.66', another.token)).status, `code ${String(n)}`).toBe(
        201,
      );
    }
    const sixth = await createTable(staff, venue.venueId);
    expect((await scanFrom('198.51.100.66', sixth.token)).status).toBe(429);
  });

  it('limits scans per address across codes, including invalid ones (guessing tokens)', async () => {
    limited.limiter.reset();
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const response = await scanFrom('198.51.100.7', String(attempt).padEnd(43, 'x'));
      expect(response.status).toBe(404);
    }
    const table = await createTable(staff, venue.venueId);
    expect((await scanFrom('198.51.100.7', table.token)).status).toBe(429); // even a valid code
    // Malformed bodies are counted per address too.
    const malformed = await limited
      .request()
      .post(`${API}/guest/sessions`)
      .set(browser)
      .set('X-Forwarded-For', '198.51.100.7')
      .send({});
    expect(malformed.status).toBe(429);
    // Another address is unaffected.
    expect((await scanFrom('198.51.100.8', table.token)).status).toBe(201);
  });

  it('an IPv6 client cannot get a fresh budget by changing address inside its /64', async () => {
    limited.limiter.reset();
    const table = await createTable(staff, venue.venueId);
    const statuses = [];
    for (let host = 1; host <= 5; host += 1) {
      statuses.push((await scanFrom(`2001:db8:1:2::${host.toString(16)}`, table.token)).status);
    }
    expect(statuses).toEqual([201, 201, 201, 429, 429]);
    expect((await scanFrom('2001:db8:1:3::1', table.token)).status).toBe(201);
  });

  it('limits reads per guest session, not across sessions', async () => {
    limited.limiter.reset();
    const table = await createTable(staff, venue.venueId);
    const ana = limited.request();
    const ivan = limited.request();
    await scanFrom('198.51.100.30', table.token, ana);
    await scanFrom('198.51.100.30', table.token, ivan);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect((await ana.get(`${API}/guest/session`)).status).toBe(200);
    }
    expect((await ana.get(`${API}/guest/session`)).status).toBe(429);
    expect((await ivan.get(`${API}/guest/session`)).status).toBe(200);
  });
});

describe('when the rate limiter itself is down', () => {
  let down = false;
  const flaky: RateLimiter = {
    hit: () =>
      down
        ? Promise.reject(new Error('redis is down'))
        : Promise.resolve({ allowed: true, count: 1, retryAfterSeconds: 1 }),
  };
  const closedApp = appInHooks({ database: 'guest_closed', rateLimiter: flaky });

  it('guest endpoints FAIL CLOSED while staff authentication still fails open', async () => {
    const app = closedApp();
    {
      const venue = await createVenue(app, 'A');
      const staff = await signIn(app, venue.platform.email);
      const table = await createTable(staff, venue.venueId);
      const seated = app.request();
      expect((await scan(app, table.token, seated)).status).toBe(201);

      down = true;
      const refused = await scan(app, table.token);
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('RATE_LIMITED');
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      expect(refused.headers['set-cookie']).toBeUndefined();
      const sessions = await app.db.owner.query(
        `SELECT 1 FROM guest_sessions WHERE table_id = $1`,
        [table.id],
      );
      expect(sessions.rowCount).toBe(1); // only the one from before the outage
      expect((await seated.get(`${API}/guest/session`)).status).toBe(429);

      // Staff sign-in is protected by the database lockout and stays available.
      const login = await app
        .request()
        .post(`${API}/auth/login`)
        .set(browser)
        .send({ email: venue.waiter.email, password: PASSWORD });
      expect(login.status).toBe(200);

      down = false;
      expect((await seated.get(`${API}/guest/session`)).status).toBe(200);
    }
  });
});

describe('logging', () => {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  const loggedApp = appInHooks({
    database: 'guest_logs',
    logger: createLogger('debug', sink),
  });

  it('neither the QR token nor the guest cookie reaches the log', async () => {
    const app = loggedApp();
    {
      const venue = await createVenue(app, 'A');
      const staff = await signIn(app, venue.platform.email);
      const table = await createTable(staff, venue.venueId);
      const guest = app.request();
      const scanned = await scan(app, table.token, guest);
      await guest.get(`${API}/guest/session`);
      await scan(app, 'Z'.repeat(43));
      expect((await rotateQr(staff, venue.venueId, table.id)).status).toBe(201);

      const log = lines.join('');
      expect(log).toContain('/api/v1/guest/sessions');
      expect(log).not.toContain(table.token);
      expect(log).not.toContain(guestCookieOf(scanned) ?? 'missing');
      expect(log).not.toContain('Z'.repeat(43));
      expect(log).not.toContain(sha256Hex(table.token));
    }
  });
});
