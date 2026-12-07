import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RateLimiter } from '../src/infra/rate-limit/rate-limiter.ts';
import {
  API,
  PASSWORD,
  type TestApp,
  appInHooks,
  browser,
  createTestApp,
  createUser,
  createVenue,
  expectedIpHash,
  signIn,
} from './support/harness.ts';

describe('rate limiting of authentication endpoints', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({
      database: 'auth_rate',
      rateLimits: {
        loginPerEmail: { limit: 3, windowSeconds: 600 },
        loginPerIp: { limit: 8, windowSeconds: 600 },
        forgotPasswordPerEmail: { limit: 2, windowSeconds: 3600 },
      },
    });
    await createUser(t, 'alice@example.test');
    await createUser(t, 'bob@example.test');
  });

  afterAll(async () => {
    await t.close();
  });

  beforeEach(() => {
    t.limiter.reset();
  });

  const login = (email: string, password = 'wrong-password-123') =>
    t.request().post(`${API}/auth/login`).set(browser).send({ email, password });

  it('limits logins per e-mail and answers 429 with Retry-After', async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1)
      expect((await login('alice@example.test')).status).toBe(401);

    const limited = await login('alice@example.test');
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.body.error.details.retry_after_seconds).toBe(
      Number(limited.headers['retry-after']),
    );
  });

  it('while limited, even the correct password is not evaluated', async () => {
    for (let attempt = 1; attempt <= 3; attempt += 1) await login('alice@example.test');
    const response = await login('alice@example.test', PASSWORD);
    expect(response.status).toBe(429);
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('counts the e-mail case-insensitively and trimmed, so it cannot be dodged by re-spelling it', async () => {
    await login('alice@example.test');
    await login('ALICE@example.test');
    await login('  Alice@Example.Test ');
    expect((await login('aLiCe@example.test')).status).toBe(429);
  });

  it('padding the address with whitespace does not escape the per-e-mail limit', async () => {
    // Regression: the length check used to run on the raw value, so an address
    // padded beyond 254 characters was valid for login but had no counter.
    const padded = `alice@example.test${' '.repeat(300)}`;
    for (let attempt = 1; attempt <= 3; attempt += 1)
      expect((await login(padded)).status).toBe(401);
    expect((await login(padded)).status).toBe(429);
    expect((await login(`${' '.repeat(400)}ALICE@example.test`)).status).toBe(429);
    expect((await login('alice@example.test')).status).toBe(429);
  });

  it('padding does not escape the password reset limit either (no mail bombing)', async () => {
    t.emails.clear();
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await t
        .request()
        .post(`${API}/auth/password/forgot`)
        .set(browser)
        .send({ email: `bob@example.test${' '.repeat(260 + attempt)}` });
    }
    await t.drain();
    expect(t.emails.sent.filter((message) => message.to === 'bob@example.test')).toHaveLength(2);
  });

  it('one e-mail being limited does not affect another', async () => {
    for (let attempt = 1; attempt <= 4; attempt += 1) await login('alice@example.test');
    expect((await login('bob@example.test', PASSWORD)).status).toBe(200);
  });

  it('the window ends', async () => {
    // A fresh account: alice has collected enough failures above to be locked by the database.
    const dave = await createUser(t, 'dave@example.test');
    for (let attempt = 1; attempt <= 4; attempt += 1) await login(dave.email);
    expect((await login(dave.email, PASSWORD)).status).toBe(429);
    t.clock.advanceMinutes(11);
    expect((await login(dave.email, PASSWORD)).status).toBe(200);
  });

  it('limits logins per IP across different e-mails (credential stuffing)', async () => {
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      expect((await login(`victim${attempt}@example.test`)).status).toBe(401);
    }
    expect((await login('victim9@example.test')).status).toBe(429);
  });

  it('a forged X-Forwarded-For does not create a new identity when no proxy is trusted', async () => {
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      await t
        .request()
        .post(`${API}/auth/login`)
        .set(browser)
        .set('X-Forwarded-For', `203.0.113.${attempt}`)
        .send({ email: `spoof${attempt}@example.test`, password: 'wrong-password-123' });
    }
    const response = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .set('X-Forwarded-For', '203.0.113.200')
      .send({ email: 'spoof-final@example.test', password: 'wrong-password-123' });
    expect(response.status).toBe(429);

    const hashes = await t.db.owner.query<{ ip_hash: string }>(
      `SELECT DISTINCT ip_hash FROM audit_logs WHERE action = 'auth.login_failed'`,
    );
    expect(hashes.rows).toEqual([{ ip_hash: expectedIpHash('127.0.0.1') }]);
  });

  it('limits password reset requests per e-mail, still answering 202 until the limit', async () => {
    const forgot = () =>
      t
        .request()
        .post(`${API}/auth/password/forgot`)
        .set(browser)
        .send({ email: 'alice@example.test' });
    expect((await forgot()).status).toBe(202);
    expect((await forgot()).status).toBe(202);
    expect((await forgot()).status).toBe(429);
    await t.drain();
    expect(t.emails.sent.filter((mail) => mail.to === 'alice@example.test')).toHaveLength(2);
  });
});

describe('rate limiting of invitations', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({
      database: 'invite_rate',
      rateLimits: { invitePerUser: { limit: 2, windowSeconds: 3600 } },
    });
  });

  afterAll(async () => {
    await t.close();
  });

  it('limits how many invitation mails one person can send, per person', async () => {
    const venue = await createVenue(t, 'A');
    // Staff is the platform's (A-213): its administrators invite, with the mail ticked.
    const admin = await signIn(t, venue.platform.email);
    const colleague = await createUser(t, 'second-platform@example.test', 'Platforma', {
      platformAdmin: true,
    });
    const other = await signIn(t, colleague.email);
    const invite = (agent: typeof admin, n: number) =>
      agent
        .post(`${API}/venues/${venue.venueId}/invitations`)
        .set(browser)
        .send({ email: `rate${String(n)}@example.test`, roles: ['WAITER'], sendEmail: true });

    expect((await invite(admin, 1)).status).toBe(201);
    expect((await invite(admin, 2)).status).toBe(201);
    const limited = await invite(admin, 3);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    // Counted per person: a colleague is not affected.
    expect((await invite(other, 4)).status).toBe(201);

    await t.drain();
    // Invitations only (sign-ins may be told of too, A-204).
    expect(
      t.emails.sent
        .filter((message) => message.kind === 'invitation')
        .map((message) => message.to)
        .sort(),
    ).toEqual(['rate1@example.test', 'rate2@example.test', 'rate4@example.test']);
    t.clock.advanceMinutes(61);
    const again = await signIn(t, venue.platform.email);
    expect((await invite(again, 5)).status).toBe(201);
    await t.drain();
  });
});

describe('trusted proxy', () => {
  const app = appInHooks({ database: 'auth_proxy', env: { TRUST_PROXY_HOPS: '1' } });
  it('with TRUST_PROXY_HOPS=1 the client address comes from X-Forwarded-For', async () => {
    const t = app();
    await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .set('X-Forwarded-For', '198.51.100.7')
      .send({ email: 'nobody@example.test', password: 'wrong-password-123' });
    // Two hops claimed, one trusted: the right-most untrusted address is used, not the spoofable left-most.
    await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .set('X-Forwarded-For', '10.9.9.9, 198.51.100.8')
      .send({ email: 'nobody@example.test', password: 'wrong-password-123' });
    const hashes = await t.db.owner.query<{ ip_hash: string }>(
      `SELECT ip_hash FROM audit_logs WHERE action = 'auth.login_failed' ORDER BY created_at, id`,
    );
    expect(hashes.rows.map((row) => row.ip_hash)).toEqual([
      expectedIpHash('198.51.100.7'),
      expectedIpHash('198.51.100.8'),
    ]);
  });
});

describe('when the rate limiter itself is down', () => {
  const broken: RateLimiter = { hit: () => Promise.reject(new Error('redis is down')) };
  const app = appInHooks({ database: 'auth_limiter_down', rateLimiter: broken });
  it('authentication endpoints fail OPEN (the database lockout still protects accounts)', async () => {
    const t = app();
    const user = await createUser(t, 'carol@example.test');
    const ok = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: user.email, password: PASSWORD });
    expect(ok.status).toBe(200);

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const response = await t
        .request()
        .post(`${API}/auth/login`)
        .set(browser)
        .send({ email: user.email, password: 'wrong-password-123' });
      expect(response.status).toBe(401);
    }
    // Locked by the database even though no rate limit could be applied.
    const locked = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: user.email, password: PASSWORD });
    expect(locked.status).toBe(401);
  });
});
