import { Writable } from 'node:stream';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/common/security/tokens.ts';
import { createLogger } from '../src/infra/logging/logger.ts';
import type { RateLimiter } from '../src/infra/rate-limit/rate-limiter.ts';
import {
  API,
  PASSWORD,
  type CreatedTable,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTable,
  createTestApp,
  createVenue,
  expectedIpHash,
  guestCookieOf,
  scan,
  sessionCookieOf,
  setCookieHeader,
  signIn,
} from './support/harness.ts';

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let owner: supertest.Agent;
let otherOwner: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'guest_sessions' });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  owner = await signIn(t, a.owner.email);
  otherOwner = await signIn(t, b.owner.email);
});

afterAll(async () => {
  await t.close();
});

const current = (agent: supertest.Agent) => agent.get(`${API}/guest/session`);
const patchTable = async (
  table: CreatedTable,
  body: Record<string, unknown>,
  agent = owner,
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
    const table = await createTable(owner, a.venueId, { number: '7', name: 'Kod prozora' });
    const response = await scan(t, table.token);
    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      venue: { name: 'Venue A', currency: 'EUR' },
      table: { number: '7', name: 'Kod prozora' },
      expiresAt: expect.any(String) as string,
      orderingEnabled: true,
    });
    // Nothing a guest could later send back as an "authority".
    expect(JSON.stringify(response.body)).not.toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
    );
    expect(JSON.stringify(response.body)).not.toContain(table.token);
  });

  it('sets an HttpOnly, SameSite=Lax, host-only cookie that expires with the session', async () => {
    const table = await createTable(owner, a.venueId);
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
    const table = await createTable(owner, a.venueId);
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
    const etag = (await otherOwner.get(`${API}/venues/${b.venueId}`)).headers.etag ?? '';
    await otherOwner
      .patch(`${API}/venues/${b.venueId}`)
      .set(browser)
      .set('If-Match', etag)
      .send({ guestSessionTtlMinutes: 30 });
    const table = await createTable(otherOwner, b.venueId);
    expect((await scan(t, table.token)).status).toBe(201);
    expect((await sessionsOf(table))[0]?.ttl_minutes).toBe(30);
  });

  it('scanning the same code again reuses the session instead of minting another', async () => {
    const table = await createTable(owner, a.venueId);
    const guest = t.request();
    const first = await scan(t, table.token, guest);
    const again = await scan(t, table.token, guest);
    expect(again.status).toBe(200);
    expect(again.headers['set-cookie']).toBeUndefined();
    expect(again.body).toEqual(first.body);
    expect(await sessionsOf(table)).toHaveLength(1);
  });

  it('scanning another table moves the guest there: a new session, the old one untouched', async () => {
    const first = await createTable(owner, a.venueId, { number: 'First' });
    const second = await createTable(owner, a.venueId, { number: 'Second' });
    const guest = t.request();
    const atFirst = await scan(t, first.token, guest);
    const moved = await scan(t, second.token, guest);
    expect(moved.status).toBe(201);
    expect(guestCookieOf(moved)).not.toBe(guestCookieOf(atFirst));
    expect((await current(guest)).body.table.number).toBe('Second');
    expect(await sessionsOf(first)).toHaveLength(1);
    expect(await sessionsOf(second)).toHaveLength(1);
  });

  it('two guests at one table have independent sessions', async () => {
    const table = await createTable(owner, a.venueId);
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
    const rotated = await createTable(owner, a.venueId);
    await owner
      .post(`${API}/venues/${a.venueId}/tables/${rotated.id}/qr/rotate`)
      .set(browser)
      .send({});
    const revoked = await createTable(owner, a.venueId);
    await owner.delete(`${API}/venues/${a.venueId}/tables/${revoked.id}/qr`).set(browser);
    const inactive = await createTable(owner, a.venueId, { active: false });
    const deleted = await createTable(owner, a.venueId);
    await owner.delete(`${API}/venues/${a.venueId}/tables/${deleted.id}`).set(browser);
    const c = await createVenue(t, 'Suspended');
    const suspended = await createTable(await signIn(t, c.owner.email), c.venueId);
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [c.venueId]);
    // A staff session token and a guest session token are not QR tokens either.
    const staffToken = sessionCookieOf(
      await t
        .request()
        .post(`${API}/auth/login`)
        .set(browser)
        .send({ email: a.waiter.email, password: PASSWORD }),
    );
    const live = await createTable(owner, a.venueId);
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
    const table = await createTable(owner, a.venueId);
    const guest = t.request();
    expect((await scan(t, table.token, guest)).status).toBe(201);
    await t.db.owner.query(`UPDATE tables SET deleted_at = now() WHERE id = $1`, [table.id]);
    const response = await scan(t, table.token);
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('QR_INVALID');
    expect((await current(guest)).status).toBe(401);
  });

  it('an inactive table works again when it is reactivated', async () => {
    const table = await createTable(owner, a.venueId, { active: false });
    expect((await scan(t, table.token)).status).toBe(404);
    await patchTable(table, { active: true });
    expect((await scan(t, table.token)).status).toBe(201);
  });
});

describe('ordering paused on a table', () => {
  it('a new scan is told so (the holder of a valid code is not lied to); no session is created', async () => {
    const table = await createTable(owner, a.venueId, { orderingEnabled: false });
    const response = await scan(t, table.token);
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('ORDERING_PAUSED');
    expect(response.headers['set-cookie']).toBeUndefined();
    expect(await sessionsOf(table)).toHaveLength(0);
  });

  it('a guest already seated keeps the session and sees that ordering is paused', async () => {
    const table = await createTable(owner, a.venueId);
    const guest = t.request();
    await scan(t, table.token, guest);
    await patchTable(table, { orderingEnabled: false });
    const paused = await current(guest);
    expect(paused.status).toBe(200);
    expect(paused.body.orderingEnabled).toBe(false);
    await patchTable(table, { orderingEnabled: true });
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
    const table = await createTable(owner, a.venueId);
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
    const mine = await createTable(owner, a.venueId, { number: 'Mine' });
    await createTable(owner, a.venueId, { number: 'Other' });
    await createTable(otherOwner, b.venueId, { number: 'Mine' });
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
    const table = await createTable(owner, a.venueId);
    const guest = t.request();
    const started = await scan(t, table.token, guest);
    const expiresAt = (started.body as { expiresAt: string }).expiresAt;

    // Active the whole time: every 20 minutes for almost three hours.
    for (let minutes = 20; minutes < 180; minutes += 20) {
      t.clock.advanceMinutes(20);
      const response = await current(guest);
      expect(response.status, `after ${String(minutes)} minutes`).toBe(200);
      expect(response.body.expiresAt).toBe(expiresAt);
    }
    t.clock.advanceMinutes(21);
    const expired = await current(guest);
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('SESSION_EXPIRED');
    expect(String(expired.headers['set-cookie'])).toMatch(/tf_guest=;/);

    // The guest scans again and gets a NEW session.
    const again = await scan(t, table.token, guest);
    expect(again.status).toBe(201);
    expect(await sessionsOf(table)).toHaveLength(2);
  });

  it('writes last_seen_at at most once per 5 minutes', async () => {
    const table = await createTable(owner, a.venueId);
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
    t.clock.advanceMinutes(4);
    await current(guest);
    expect(await lastSeen()).toBe(initial);
    t.clock.advanceMinutes(2);
    await current(guest);
    expect(await lastSeen()).toBeGreaterThan(initial ?? 0);
  });

  it('deactivating the table suspends its sessions; a suspended venue ends them', async () => {
    const table = await createTable(owner, a.venueId);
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
    const closingOwner = await signIn(t, c.owner.email);
    const theirTable = await createTable(closingOwner, c.venueId);
    const theirGuest = t.request();
    await scan(t, theirTable.token, theirGuest);
    expect((await current(theirGuest)).status).toBe(200);
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [c.venueId]);
    expect((await current(theirGuest)).status).toBe(401);
  });
});

describe('spam protection in the database (holds whatever the rate limiter does)', () => {
  it('one code can hold at most 40 live sessions; expired ones do not count', async () => {
    const table = await createTable(owner, a.venueId);
    const other = await createTable(owner, a.venueId);
    for (let guest = 1; guest <= 40; guest += 1) {
      expect((await scan(t, table.token)).status, `guest ${String(guest)}`).toBe(201);
    }
    const refused = await scan(t, table.token);
    expect(refused.status).toBe(429);
    expect(refused.body.error).toMatchObject({
      code: 'RATE_LIMITED',
      details: { reason: 'table_session_limit' },
    });
    expect(refused.headers['set-cookie']).toBeUndefined();
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(await sessionsOf(table)).toHaveLength(40);
    // Another table is not affected.
    expect((await scan(t, other.token)).status).toBe(201);

    // When sessions expire, there is room again.
    t.clock.advanceMinutes(181);
    expect((await scan(t, table.token)).status).toBe(201);
  });

  it('a burst of 60 simultaneous scans of one code creates exactly 40 sessions', async () => {
    const table = await createTable(owner, a.venueId);
    const responses = await Promise.all(Array.from({ length: 60 }, () => scan(t, table.token)));
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([...Array<number>(40).fill(201), ...Array<number>(20).fill(429)]);
    expect(await sessionsOf(table)).toHaveLength(40);
  });

  it('rotating the code makes room: sessions of a dead code do not keep new guests out', async () => {
    const table = await createTable(owner, a.venueId);
    await Promise.all(Array.from({ length: 40 }, () => scan(t, table.token)));
    expect((await scan(t, table.token)).status).toBe(429);
    const rotated = await owner
      .post(`${API}/venues/${a.venueId}/tables/${table.id}/qr/rotate`)
      .set(browser)
      .send({});
    const newToken = (rotated.body as { url: string }).url.split('/t/')[1] ?? '';
    expect((await scan(t, newToken)).status).toBe(201);
  });
});

describe('rate limiting of guest endpoints', () => {
  let limited: TestApp;
  let venue: VenueWithUsers;
  let staff: supertest.Agent;

  beforeAll(async () => {
    limited = await createTestApp({
      database: 'guest_rate',
      rateLimits: {
        guestSessionCreatePerCode: { limit: 3, windowSeconds: 300 },
        guestSessionCreatePerIp: { limit: 8, windowSeconds: 300 },
        guestReadPerSession: { limit: 4, windowSeconds: 60 },
      },
    });
    venue = await createVenue(limited, 'A');
    staff = await signIn(limited, venue.owner.email);
  });

  afterAll(async () => {
    await limited.close();
  });

  it('limits scans per code (per table) and answers 429 with Retry-After', async () => {
    limited.limiter.reset();
    const table = await createTable(staff, venue.venueId);
    const other = await createTable(staff, venue.venueId);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      expect((await scan(limited, table.token)).status).toBe(201);
    }
    const refused = await scan(limited, table.token);
    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(refused.headers['set-cookie']).toBeUndefined();
    // Another table's code has its own counter.
    expect((await scan(limited, other.token)).status).toBe(201);
    // The window ends.
    limited.clock.advanceMinutes(6);
    expect((await scan(limited, table.token)).status).toBe(201);
  });

  it('limits scans per IP across codes, including invalid ones (guessing tokens)', async () => {
    limited.limiter.reset();
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const response = await scan(limited, String(attempt).padEnd(43, 'x'));
      expect(response.status).toBe(404);
    }
    const table = await createTable(staff, venue.venueId);
    expect((await scan(limited, table.token)).status).toBe(429); // even a valid code
    // Malformed tokens are counted per IP too.
    const malformed = await limited.request().post(`${API}/guest/sessions`).set(browser).send({});
    expect(malformed.status).toBe(429);
  });

  it('limits reads per guest session, not across sessions', async () => {
    limited.limiter.reset();
    const table = await createTable(staff, venue.venueId);
    const ana = limited.request();
    const ivan = limited.request();
    await scan(limited, table.token, ana);
    await scan(limited, table.token, ivan);
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect((await ana.get(`${API}/guest/session`)).status).toBe(200);
    }
    expect((await ana.get(`${API}/guest/session`)).status).toBe(429);
    expect((await ivan.get(`${API}/guest/session`)).status).toBe(200);
  });
});

describe('when the rate limiter itself is down', () => {
  it('guest endpoints FAIL CLOSED while staff authentication still fails open', async () => {
    let down = false;
    const flaky: RateLimiter = {
      hit: () =>
        down
          ? Promise.reject(new Error('redis is down'))
          : Promise.resolve({ allowed: true, count: 1, retryAfterSeconds: 1 }),
    };
    const app = await createTestApp({ database: 'guest_closed', rateLimiter: flaky });
    try {
      const venue = await createVenue(app, 'A');
      const staff = await signIn(app, venue.owner.email);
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
    } finally {
      await app.close();
    }
  });
});

describe('logging', () => {
  it('neither the QR token nor the guest cookie reaches the log', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });
    const app = await createTestApp({
      database: 'guest_logs',
      logger: createLogger('debug', sink),
    });
    try {
      const venue = await createVenue(app, 'A');
      const staff = await signIn(app, venue.owner.email);
      const table = await createTable(staff, venue.venueId);
      const guest = app.request();
      const scanned = await scan(app, table.token, guest);
      await guest.get(`${API}/guest/session`);
      await scan(app, 'Z'.repeat(43));
      await staff
        .post(`${API}/venues/${venue.venueId}/tables/${table.id}/qr/rotate`)
        .set(browser)
        .send({});

      const log = lines.join('');
      expect(log).toContain('/api/v1/guest/sessions');
      expect(log).not.toContain(table.token);
      expect(log).not.toContain(guestCookieOf(scanned) ?? 'missing');
      expect(log).not.toContain('Z'.repeat(43));
      expect(log).not.toContain(sha256Hex(table.token));
    } finally {
      await app.close();
    }
  });
});
