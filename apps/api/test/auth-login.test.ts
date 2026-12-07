import { hash } from '@node-rs/argon2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  API,
  PASSWORD,
  type TestApp,
  type VenueWithUsers,
  auditActions,
  browser,
  createTestApp,
  createUser,
  createVenue,
  expectedIpHash,
  sessionCookieOf,
  setCookieHeader,
  signIn,
} from './support/harness.ts';
import { ARGON2ID, PasswordService } from '../src/modules/auth/password.service.ts';

let t: TestApp;
let venue: VenueWithUsers;

beforeAll(async () => {
  t = await createTestApp({ database: 'auth_login' });
  venue = await createVenue(t, 'A');
});

afterAll(async () => {
  await t.close();
});

const login = (email: string, password: string) =>
  t.request().post(`${API}/auth/login`).set(browser).send({ email, password });

/** An error body without the per-request id, for comparing responses. */
const withoutRequestId = (body: { error: Record<string, unknown> }) => {
  const { request_id: _ignored, ...rest } = body.error;
  return rest;
};

describe('POST /auth/login', () => {
  it('signs in and returns the user, MFA state and memberships', async () => {
    const response = await login(venue.waiter.email, PASSWORD);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      user: {
        id: venue.waiter.id,
        email: venue.waiter.email,
        name: 'Waiter',
        isPlatformAdmin: false,
      },
      mfa: { state: 'NOT_REQUIRED', enrolled: false, required: false },
      memberships: [
        {
          venueId: venue.venueId,
          venueName: 'Venue A',
          venueStatus: 'ACTIVE',
          memberId: venue.waiterMemberId,
          role: 'WAITER',
          roles: ['WAITER'],
          permissions: [
            'venue.read',
            'venue.ordering',
            'table.read',
            'table.ordering',
            'menu.read',
            'menu.availability',
            'order.read',
            'order.transition',
          ],
        },
      ],
    });
  });

  it('sets an HttpOnly, SameSite=Lax, host-only session cookie holding an opaque 256-bit token', async () => {
    const response = await login(venue.waiter.email, PASSWORD);
    const header = setCookieHeader(response);
    expect(header).toMatch(/^tf_session=[A-Za-z0-9_-]{43};/);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Path=/');
    expect(header).not.toContain('Domain=');
    expect(header).toMatch(/Expires=/);
    expect(header).not.toContain('Secure'); // APP_ENV=test; staging and production add it (see session-cookie test)
  });

  it('stores only the SHA-256 of the token, and the IP only as an HMAC', async () => {
    const response = await login(venue.waiter.email, PASSWORD);
    const token = sessionCookieOf(response) ?? '';
    const stored = await t.db.owner.query<{
      token_hash: string;
      ip_hash: string;
      user_agent: string | null;
    }>(
      `SELECT token_hash, ip_hash, user_agent FROM user_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [venue.waiter.id],
    );
    const row = stored.rows[0];
    expect(row?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.token_hash).not.toContain(token);
    expect(row?.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.ip_hash).toBe(expectedIpHash('127.0.0.1'));
    const anywhere = await t.db.owner.query(`SELECT 1 FROM user_sessions WHERE token_hash = $1`, [
      token.padEnd(64, '0'),
    ]);
    expect(anywhere.rowCount).toBe(0);
  });

  it('the e-mail is case-insensitive', async () => {
    const response = await login(venue.waiter.email.toUpperCase(), PASSWORD);
    expect(response.status).toBe(200);
  });

  it('answers identically for an unknown e-mail, a wrong password, a disabled, a deleted and a credential-less account', async () => {
    const disabled = await createUser(t, 'disabled@example.test');
    await t.db.owner.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [disabled.id]);
    const deleted = await createUser(t, 'deleted@example.test');
    await t.db.owner.query(`UPDATE users SET deleted_at = now() WHERE id = $1`, [deleted.id]);
    // The kitchen user of the fixture is created with credentials; make one without.
    await t.db.owner.query(
      `INSERT INTO users (id, email, name) VALUES (gen_random_uuid(), 'nocreds@example.test', 'No Creds')`,
    );

    const responses = await Promise.all([
      login('nobody@example.test', PASSWORD),
      login(venue.waiter.email, 'wrong-password-123'),
      login(disabled.email, PASSWORD),
      login(deleted.email, PASSWORD),
      login('nocreds@example.test', PASSWORD),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(401);
      expect(withoutRequestId(response.body)).toEqual({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid e-mail or password.',
        details: {},
      });
      expect(response.headers['set-cookie']).toBeUndefined();
    }
    // Same headers too (nothing like a distinguishing Retry-After).
    const headerNames = responses.map((response) => Object.keys(response.headers).sort().join(','));
    expect(new Set(headerNames).size).toBe(1);
  });

  it('upgrades a hash made with older Argon2 parameters on the next successful login', async () => {
    const user = await createUser(t, 'old-hash@example.test');
    const weak = await hash(PASSWORD, {
      algorithm: ARGON2ID,
      memoryCost: 8192,
      timeCost: 2,
      parallelism: 1,
    });
    await t.db.owner.query(`UPDATE user_credentials SET password_hash = $2 WHERE user_id = $1`, [
      user.id,
      weak,
    ]);

    expect((await login(user.email, PASSWORD)).status).toBe(200);
    const stored = await t.db.owner.query<{ password_hash: string }>(
      `SELECT password_hash FROM user_credentials WHERE user_id = $1`,
      [user.id],
    );
    expect(stored.rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect((await login(user.email, PASSWORD)).status).toBe(200); // the new hash works
  });

  describe('input validation', () => {
    it.each([
      [{}, ['email', 'password']],
      [{ email: 'not-an-email', password: 'x' }, ['email']],
      [{ email: 'a@example.test', password: '' }, ['password']],
      [{ email: 'a@example.test', password: 'x', admin: true }, ['']],
      [{ email: 'a@example.test', password: 'x'.repeat(2000) }, ['password']],
      [{ email: { $ne: null }, password: 'x' }, ['email']],
    ])('rejects %j with VALIDATION_FAILED naming %j', async (body, paths) => {
      const response = await t.request().post(`${API}/auth/login`).set(browser).send(body);
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
      const issues = response.body.error.details.issues as { path: string; message: string }[];
      expect(issues.map((issue) => issue.path).sort()).toEqual([...paths].sort());
      for (const issue of issues) expect(issue.message).toMatch(/^[a-z][a-z0-9_]*$/);
    });

    it('never echoes a submitted value in the error', async () => {
      const secret = 'S3cret-Value-Do-Not-Echo';
      const response = await t
        .request()
        .post(`${API}/auth/login`)
        .set(browser)
        .send({ email: secret, password: secret, extra: secret });
      expect(response.status).toBe(422);
      expect(JSON.stringify(response.body)).not.toContain(secret);
    });

    it('answers malformed JSON with the standard envelope', async () => {
      const response = await t
        .request()
        .post(`${API}/auth/login`)
        .set(browser)
        .set('Content-Type', 'application/json')
        .send('{"email": ');
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
      expect(response.body.error.request_id).toBeTruthy();
      expect(JSON.stringify(response.body)).not.toMatch(/SyntaxError|at JSON|stack/i);
    });

    it('refuses a body larger than 100 kB', async () => {
      const response = await t
        .request()
        .post(`${API}/auth/login`)
        .set(browser)
        .send({ email: 'a@example.test', password: 'x', padding: 'p'.repeat(200_000) });
      expect(response.status).toBe(413);
      expect(response.body.error.code).toBe('VALIDATION_FAILED');
    });
  });

  it('audits success and failure without e-mail addresses or raw IPs', async () => {
    const user = await createUser(t, 'audited@example.test');
    await login(user.email, 'wrong-password-123');
    await login(user.email, PASSWORD);
    await login('ghost-for-audit@example.test', PASSWORD);

    const rows = await t.db.owner.query<{
      action: string;
      actor_type: string;
      venue_id: string | null;
      after: unknown;
      ip_hash: string | null;
      request_id: string | null;
    }>(
      `SELECT action, actor_type, venue_id, after, ip_hash, request_id FROM audit_logs
       WHERE actor_user_id = $1 ORDER BY created_at, id`,
      [user.id],
    );
    expect(rows.rows.map((row) => [row.action, row.after])).toEqual([
      ['auth.login_failed', { reason: 'bad_password' }],
      ['auth.login_succeeded', null],
    ]);
    for (const row of rows.rows) {
      expect(row.venue_id).toBeNull();
      expect(row.actor_type).toBe('STAFF');
      expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.request_id).toBeTruthy();
    }

    const unknown = await t.db.owner.query<{ actor_type: string; after: unknown }>(
      `SELECT actor_type, after FROM audit_logs WHERE action = 'auth.login_failed' AND actor_user_id IS NULL`,
    );
    expect(unknown.rows).toContainEqual({
      actor_type: 'SYSTEM',
      after: { reason: 'unknown_user' },
    });
    const everything = await t.db.owner.query<{ dump: string }>(
      `SELECT coalesce(string_agg(after::text, ' '), '') AS dump FROM audit_logs`,
    );
    expect(everything.rows[0]?.dump).not.toMatch(/@example\.test|127\.0\.0\.1/);
  });
});

describe('account lockout (database, works without Redis)', () => {
  it('locks after 10 consecutive wrong passwords; even the correct password is then refused', async () => {
    const user = await createUser(t, 'lockout@example.test');
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      expect((await login(user.email, 'wrong-password-123')).status).toBe(401);
    }
    const state = await t.db.owner.query<{ failed_attempts: number; locked: boolean }>(
      `SELECT failed_attempts, locked_until IS NOT NULL AS locked FROM user_credentials WHERE user_id = $1`,
      [user.id],
    );
    expect(state.rows[0]).toEqual({ failed_attempts: 10, locked: true });

    const whileLocked = await login(user.email, PASSWORD);
    expect(whileLocked.status).toBe(401);
    expect(whileLocked.body.error.code).toBe('INVALID_CREDENTIALS'); // indistinguishable from a wrong password

    // Attempts during the lock do not extend it.
    const lockedUntil = await t.db.owner.query<{ locked_until: Date }>(
      `SELECT locked_until FROM user_credentials WHERE user_id = $1`,
      [user.id],
    );
    await login(user.email, 'wrong-password-123');
    const after = await t.db.owner.query<{ locked_until: Date; failed_attempts: number }>(
      `SELECT locked_until, failed_attempts FROM user_credentials WHERE user_id = $1`,
      [user.id],
    );
    expect(after.rows[0]?.locked_until).toEqual(lockedUntil.rows[0]?.locked_until);
    expect(after.rows[0]?.failed_attempts).toBe(10);

    expect(
      await auditActions(t, `actor_user_id = $1 AND after ->> 'reason' = 'locked'`, [user.id]),
    ).toHaveLength(2);
  });

  it('unlocks after 15 minutes, and a success resets the counter', async () => {
    const user = await createUser(t, 'unlock@example.test');
    for (let attempt = 1; attempt <= 10; attempt += 1)
      await login(user.email, 'wrong-password-123');
    expect((await login(user.email, PASSWORD)).status).toBe(401);

    t.clock.advanceMinutes(14);
    expect((await login(user.email, PASSWORD)).status).toBe(401);
    t.clock.advanceMinutes(2);
    expect((await login(user.email, PASSWORD)).status).toBe(200);

    const state = await t.db.owner.query(
      `SELECT failed_attempts, locked_until FROM user_credentials WHERE user_id = $1`,
      [user.id],
    );
    expect(state.rows[0]).toEqual({ failed_attempts: 0, locked_until: null });
  });

  it('after a lock expires, one more failure starts a fresh count instead of locking again', async () => {
    const user = await createUser(t, 'fresh-count@example.test');
    for (let attempt = 1; attempt <= 10; attempt += 1)
      await login(user.email, 'wrong-password-123');
    t.clock.advanceMinutes(16);
    await login(user.email, 'wrong-password-123');
    const state = await t.db.owner.query(
      `SELECT failed_attempts, locked_until FROM user_credentials WHERE user_id = $1`,
      [user.id],
    );
    expect(state.rows[0]).toEqual({ failed_attempts: 1, locked_until: null });
    expect((await login(user.email, PASSWORD)).status).toBe(200);
  });

  it('9 failures, a success, 9 failures: never locked ("consecutive" means consecutive)', async () => {
    const user = await createUser(t, 'consecutive@example.test');
    for (let attempt = 1; attempt <= 9; attempt += 1) await login(user.email, 'wrong-password-123');
    expect((await login(user.email, PASSWORD)).status).toBe(200);
    for (let attempt = 1; attempt <= 9; attempt += 1) await login(user.email, 'wrong-password-123');
    expect((await login(user.email, PASSWORD)).status).toBe(200);
  });

  it('10 simultaneous wrong passwords are all counted', async () => {
    const user = await createUser(t, 'burst@example.test');
    await Promise.all(Array.from({ length: 10 }, () => login(user.email, 'wrong-password-123')));
    const state = await t.db.owner.query<{ failed_attempts: number; locked: boolean }>(
      `SELECT failed_attempts, locked_until IS NOT NULL AS locked FROM user_credentials WHERE user_id = $1`,
      [user.id],
    );
    expect(state.rows[0]).toEqual({ failed_attempts: 10, locked: true });
  });

  it('a burst of 40 simultaneous guesses gets exactly 10 passwords evaluated, the rest find the account locked', async () => {
    const user = await createUser(t, 'flood@example.test');
    const responses = await Promise.all(
      Array.from({ length: 40 }, () => login(user.email, 'wrong-password-123')),
    );
    expect(responses.map((response) => response.status)).toEqual(Array(40).fill(401));

    const state = await t.db.owner.query<{ failed_attempts: number; locked: boolean }>(
      `SELECT failed_attempts, locked_until IS NOT NULL AS locked FROM user_credentials WHERE user_id = $1`,
      [user.id],
    );
    expect(state.rows[0]).toEqual({ failed_attempts: 10, locked: true });

    const reasons = await t.db.owner.query<{ reason: string; n: string; announced: string }>(
      `SELECT after ->> 'reason' AS reason, count(*) AS n,
              count(*) FILTER (WHERE after ->> 'account_locked' = 'true') AS announced
         FROM audit_logs WHERE actor_user_id = $1 AND action = 'auth.login_failed'
        GROUP BY 1 ORDER BY 1`,
      [user.id],
    );
    expect(reasons.rows).toEqual([
      { reason: 'bad_password', n: '10', announced: '1' },
      { reason: 'locked', n: '30', announced: '0' },
    ]);
  });

  it('the correct password inside such a burst cannot be reached after the 10 attempts are used up', async () => {
    const user = await createUser(t, 'flood-then-right@example.test');
    await Promise.all(Array.from({ length: 25 }, () => login(user.email, 'wrong-password-123')));
    expect((await login(user.email, PASSWORD)).status).toBe(401);
  });

  it('a login verified against a password that was changed in the meantime produces no session', async () => {
    const user = await createUser(t, 'inflight@example.test');
    const replacement = await hash('a-completely-different-passphrase', {
      algorithm: ARGON2ID,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    const passwords = t.app.get(PasswordService);
    const original = passwords.verify.bind(passwords);
    const spy = vi.spyOn(passwords, 'verify').mockImplementationOnce(async (stored, candidate) => {
      const matches = await original(stored, candidate);
      // The password is reset between this login's verification and its session.
      await t.db.owner.query(`UPDATE user_credentials SET password_hash = $2 WHERE user_id = $1`, [
        user.id,
        replacement,
      ]);
      return matches;
    });
    const response = await login(user.email, PASSWORD);
    spy.mockRestore();

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(response.headers['set-cookie']).toBeUndefined();
    const sessions = await t.db.owner.query(`SELECT 1 FROM user_sessions WHERE user_id = $1`, [
      user.id,
    ]);
    expect(sessions.rowCount).toBe(0);
    expect(
      await auditActions(t, `actor_user_id = $1 AND after ->> 'reason' = 'credentials_changed'`, [
        user.id,
      ]),
    ).toEqual(['auth.login_failed']);
    // The old password is dead, the new one works.
    expect((await login(user.email, PASSWORD)).status).toBe(401);
    expect((await login(user.email, 'a-completely-different-passphrase')).status).toBe(200);
  });

  it('failures of an unknown e-mail lock nobody', async () => {
    for (let attempt = 1; attempt <= 12; attempt += 1)
      await login('ghost@example.test', 'wrong-password-123');
    const locked = await t.db.owner.query(
      `SELECT 1 FROM user_credentials WHERE locked_until IS NOT NULL AND user_id = $1`,
      [venue.waiter.id],
    );
    expect(locked.rowCount).toBe(0);
    expect((await login(venue.waiter.email, PASSWORD)).status).toBe(200);
  });
});

describe('sessions', () => {
  const me = (agent: Awaited<ReturnType<typeof signIn>>) => agent.get(`${API}/auth/me`);

  it('GET /auth/me needs a session', async () => {
    const response = await t.request().get(`${API}/auth/me`);
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('UNAUTHENTICATED');
    expect(response.body.error.request_id).toBe(response.headers['x-request-id']);
  });

  it('a garbage cookie is rejected on protected routes and ignored on public ones', async () => {
    for (const value of ['garbage', 'A'.repeat(43), '../../etc/passwd', "' OR 1=1 --"]) {
      const response = await t
        .request()
        .get(`${API}/auth/me`)
        .set('Cookie', `tf_session=${encodeURIComponent(value)}`);
      expect(response.status, value).toBe(401);
      expect(response.body.error.code).toBe('UNAUTHENTICATED');
      expect(setCookieHeader(response)).toMatch(/tf_session=;/); // the bad cookie is cleared
    }
    const login2 = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .set('Cookie', 'tf_session=garbage')
      .send({ email: venue.waiter.email, password: PASSWORD });
    expect(login2.status).toBe(200);
  });

  it('logout revokes the session on the server and clears the cookie', async () => {
    const loginResponse = await login(venue.waiter.email, PASSWORD);
    const token = sessionCookieOf(loginResponse) ?? '';
    const cookie = `tf_session=${token}`;

    const logout = await t.request().post(`${API}/auth/logout`).set(browser).set('Cookie', cookie);
    expect(logout.status).toBe(204);
    expect(setCookieHeader(logout)).toMatch(/tf_session=;.*Expires=Thu, 01 Jan 1970/);

    // The token is dead even if a client kept it.
    const replay = await t.request().get(`${API}/auth/me`).set('Cookie', cookie);
    expect(replay.status).toBe(401);
    const stored = await t.db.owner.query<{ revoked_reason: string }>(
      `SELECT revoked_reason FROM user_sessions WHERE revoked_at IS NOT NULL AND user_id = $1 ORDER BY revoked_at DESC LIMIT 1`,
      [venue.waiter.id],
    );
    expect(stored.rows[0]?.revoked_reason).toBe('logout');
  });

  it('sessions are independent: signing out one device keeps the other', async () => {
    const phone = await signIn(t, venue.waiter.email);
    const tablet = await signIn(t, venue.waiter.email);
    expect((await phone.post(`${API}/auth/logout`).set(browser)).status).toBe(204);
    expect((await me(phone)).status).toBe(401);
    expect((await me(tablet)).status).toBe(200);
  });

  it('expires after 12 hours of inactivity (SESSION_EXPIRED) and clears the cookie', async () => {
    const agent = await signIn(t, venue.waiter.email);
    t.clock.advanceMinutes(12 * 60 - 1);
    // This request is within the idle window and slides it forward...
    expect((await me(agent)).status).toBe(200);
    t.clock.advanceMinutes(12 * 60 - 1);
    expect((await me(agent)).status).toBe(200);
    // ...but 12 h and 1 min of silence is too long.
    t.clock.advanceMinutes(12 * 60 + 1);
    const expired = await me(agent);
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('SESSION_EXPIRED');
    expect(setCookieHeader(expired)).toMatch(/tf_session=;/);
  });

  it('ends at the absolute limit of 7 days however active it is', async () => {
    const agent = await signIn(t, venue.waiter.email);
    for (let hours = 0; hours < 7 * 24 - 6; hours += 6) {
      t.clock.advanceMinutes(6 * 60);
      expect((await me(agent)).status, `after ${hours + 6} h`).toBe(200);
    }
    t.clock.advanceMinutes(6 * 60 + 1);
    const response = await me(agent);
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('SESSION_EXPIRED');
  });

  it('writes last_seen_at at most once per 5 minutes', async () => {
    const agent = await signIn(t, venue.waiter.email);
    const lastSeen = async () => {
      const result = await t.db.owner.query<{ last_seen_at: Date; expires_at: Date }>(
        `SELECT last_seen_at, expires_at FROM user_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [venue.waiter.id],
      );
      return result.rows[0];
    };
    const initial = await lastSeen();
    t.clock.advanceMinutes(4);
    await me(agent);
    expect(await lastSeen()).toEqual(initial);
    t.clock.advanceMinutes(2);
    await me(agent);
    const touched = await lastSeen();
    expect(touched?.last_seen_at.getTime()).toBeGreaterThan(initial?.last_seen_at.getTime() ?? 0);
    expect(touched?.expires_at.getTime()).toBeGreaterThan(initial?.expires_at.getTime() ?? 0);
  });

  it('dies immediately when the user is disabled or deleted', async () => {
    for (const change of [`status = 'DISABLED'`, `deleted_at = now()`]) {
      const user = await createUser(t, `killed-${change.length}@example.test`);
      const agent = await signIn(t, user.email);
      expect((await me(agent)).status).toBe(200);
      await t.db.owner.query(`UPDATE users SET ${change} WHERE id = $1`, [user.id]);
      const response = await me(agent);
      expect(response.status, change).toBe(401);
      expect(response.body.error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('a session token of another kind (reset or invitation token hash) is not a session', async () => {
    const response = await login(venue.waiter.email, PASSWORD);
    const token = sessionCookieOf(response) ?? '';
    // The stored value is the hash; presenting the hash itself must not work.
    const stored = await t.db.owner.query<{ token_hash: string }>(
      `SELECT token_hash FROM user_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [venue.waiter.id],
    );
    const withHash = await t
      .request()
      .get(`${API}/auth/me`)
      .set('Cookie', `tf_session=${stored.rows[0]?.token_hash ?? ''}`);
    expect(withHash.status).toBe(401);
    expect(token).toHaveLength(43);
  });
});
