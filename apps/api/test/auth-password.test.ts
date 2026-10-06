import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  PASSWORD,
  type TestApp,
  type TestUser,
  auditActions,
  browser,
  createTestApp,
  createUser,
  signIn,
  tokenFromLastEmail,
} from './support/harness.ts';

let t: TestApp;
let counter = 0;
const NEW_PASSWORD = 'a-brand-new-passphrase-42';

beforeAll(async () => {
  t = await createTestApp({ database: 'auth_password' });
});

afterAll(async () => {
  await t.close();
});

async function newUser(): Promise<TestUser> {
  counter += 1;
  return createUser(t, `user${counter}@example.test`, `User ${counter}`);
}

const login = (email: string, password: string) =>
  t.request().post(`${API}/auth/login`).set(browser).send({ email, password });
const forgot = (email: string) =>
  t.request().post(`${API}/auth/password/forgot`).set(browser).send({ email });
const reset = (token: string, newPassword: string) =>
  t.request().post(`${API}/auth/password/reset`).set(browser).send({ token, newPassword });

async function resetTokenFor(user: TestUser): Promise<string> {
  expect((await forgot(user.email)).status).toBe(202);
  await t.drain();
  return tokenFromLastEmail(t, user.email);
}

describe('POST /auth/password/change', () => {
  it('changes the password, keeps this session and signs out every other one', async () => {
    const user = await newUser();
    const current = await signIn(t, user.email);
    const otherA = await signIn(t, user.email);
    const otherB = await signIn(t, user.email);

    const response = await current
      .post(`${API}/auth/password/change`)
      .set(browser)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(response.status).toBe(204);

    expect((await current.get(`${API}/auth/me`)).status).toBe(200);
    expect((await otherA.get(`${API}/auth/me`)).status).toBe(401);
    expect((await otherB.get(`${API}/auth/me`)).status).toBe(401);
    expect((await login(user.email, PASSWORD)).status).toBe(401);
    expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);

    const audit = await t.db.owner.query<{ after: unknown }>(
      `SELECT after FROM audit_logs WHERE actor_user_id = $1 AND action = 'auth.password_changed'`,
      [user.id],
    );
    expect(audit.rows).toEqual([{ after: { other_sessions_revoked: 2 } }]);
    const revoked = await t.db.owner.query<{ revoked_reason: string }>(
      `SELECT DISTINCT revoked_reason FROM user_sessions WHERE user_id = $1 AND revoked_at IS NOT NULL`,
      [user.id],
    );
    expect(revoked.rows).toEqual([{ revoked_reason: 'password_changed' }]);
  });

  it('needs the current password', async () => {
    const user = await newUser();
    const agent = await signIn(t, user.email);
    const response = await agent
      .post(`${API}/auth/password/change`)
      .set(browser)
      .send({ currentPassword: 'not-the-current-password', newPassword: NEW_PASSWORD });
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await login(user.email, PASSWORD)).status).toBe(200);
  });

  it.each([
    ['tiny-pw-1', ['too_short']],
    ['aaaaaaaaaaaaaaaa', ['too_few_distinct_characters']],
    ['abcdefgh'.repeat(17), ['too_long']],
  ])('rejects the weak password %j with WEAK_PASSWORD %j', async (password, violations) => {
    const user = await newUser();
    const agent = await signIn(t, user.email);
    const response = await agent
      .post(`${API}/auth/password/change`)
      .set(browser)
      .send({ currentPassword: PASSWORD, newPassword: password });
    expect(response.status).toBe(422);
    expect(response.body.error).toMatchObject({ code: 'WEAK_PASSWORD', details: { violations } });
    expect(JSON.stringify(response.body)).not.toContain(password);
    expect((await login(user.email, PASSWORD)).status).toBe(200);
  });

  it('rejects a password equal to the e-mail address', async () => {
    const user = await createUser(t, 'my.long.address@example.test');
    const agent = await signIn(t, user.email);
    const response = await agent
      .post(`${API}/auth/password/change`)
      .set(browser)
      .send({ currentPassword: PASSWORD, newPassword: 'My.Long.Address@Example.test' });
    expect(response.status).toBe(422);
    expect(response.body.error.details.violations).toEqual(['equals_email']);
  });

  it('a wrong current password counts towards the account lockout: a stolen session is not a password oracle', async () => {
    const user = await newUser();
    const agent = await signIn(t, user.email);
    const change = (currentPassword: string) =>
      agent
        .post(`${API}/auth/password/change`)
        .set(browser)
        .send({ currentPassword, newPassword: NEW_PASSWORD });

    for (let attempt = 1; attempt <= 10; attempt += 1)
      expect((await change('not-the-current-password')).status).toBe(401);
    // Locked: the correct current password is refused too, here and at login.
    const whileLocked = await change(PASSWORD);
    expect(whileLocked.status).toBe(401);
    expect(whileLocked.body.error.code).toBe('INVALID_CREDENTIALS');
    expect((await login(user.email, PASSWORD)).status).toBe(401);

    const audit = await t.db.owner.query<{ reason: string; n: string }>(
      `SELECT after ->> 'reason' AS reason, count(*) AS n FROM audit_logs
        WHERE actor_user_id = $1 AND action = 'auth.password_change_failed' GROUP BY 1 ORDER BY 1`,
      [user.id],
    );
    expect(audit.rows).toEqual([
      { reason: 'bad_password', n: '10' },
      { reason: 'locked', n: '1' },
    ]);

    t.clock.advanceMinutes(16);
    expect((await change(PASSWORD)).status).toBe(204);
    expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('a rejected NEW password is not a failed attempt', async () => {
    const user = await newUser();
    const agent = await signIn(t, user.email);
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      const response = await agent
        .post(`${API}/auth/password/change`)
        .set(browser)
        .send({ currentPassword: PASSWORD, newPassword: 'tiny-pw-1' });
      expect(response.status).toBe(422);
    }
    const state = await t.db.owner.query(
      `SELECT failed_attempts, locked_until FROM user_credentials WHERE user_id = $1`,
      [user.id],
    );
    expect(state.rows[0]).toEqual({ failed_attempts: 0, locked_until: null });
  });

  it('needs a session', async () => {
    const response = await t
      .request()
      .post(`${API}/auth/password/change`)
      .set(browser)
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(response.status).toBe(401);
  });
});

describe('POST /auth/password/forgot', () => {
  it('answers 202 with an identical, empty response whether or not the account exists', async () => {
    const user = await newUser();
    const disabled = await newUser();
    await t.db.owner.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [disabled.id]);

    const responses = await Promise.all([
      forgot(user.email),
      forgot('nobody@example.test'),
      forgot(disabled.email),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(202);
      expect(response.text).toBe('');
    }
    expect(
      new Set(responses.map((response) => Object.keys(response.headers).sort().join(','))).size,
    ).toBe(1);

    await t.drain();
    expect(t.emails.lastTo(user.email)?.kind).toBe('password_reset');
    expect(t.emails.lastTo('nobody@example.test')).toBeUndefined();
    expect(t.emails.lastTo(disabled.email)).toBeUndefined();
  });

  it('mails a link whose token is in the URL fragment and stores only its hash', async () => {
    const user = await newUser();
    const token = await resetTokenFor(user);
    const mail = t.emails.lastTo(user.email);
    expect(mail?.text).toContain(`http://localhost:3000/reset-password#token=${token}`);
    expect(mail?.text).not.toMatch(/[?&]token=/); // never in the query string

    const stored = await t.db.owner.query<{ token_hash: string; minutes: string }>(
      `SELECT token_hash, round(extract(epoch FROM (expires_at - created_at)) / 60) AS minutes
       FROM password_reset_tokens WHERE user_id = $1`,
      [user.id],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.rows[0]?.token_hash).not.toContain(token);
    expect(stored.rows[0]?.minutes).toBe('60');
    expect(await auditActions(t, `actor_user_id = $1`, [user.id])).toContain(
      'auth.password_reset_requested',
    );
  });

  it('a newer request retires the older link', async () => {
    const user = await newUser();
    const first = await resetTokenFor(user);
    const second = await resetTokenFor(user);
    expect(second).not.toBe(first);
    expect((await reset(first, NEW_PASSWORD)).status).toBe(400);
    expect((await reset(second, NEW_PASSWORD)).status).toBe(204);
  });

  it('a failing mail provider does not turn into an error for the caller', async () => {
    const user = await newUser();
    t.emails.failNext = true;
    expect((await forgot(user.email)).status).toBe(202);
    await t.drain();
    expect(t.emails.lastTo(user.email)).toBeUndefined();
    // The service still works afterwards.
    await resetTokenFor(user);
  });

  it.each([{}, { email: 'not-an-email' }, { email: 'a@example.test', extra: 1 }])(
    'rejects %j',
    async (body) => {
      const response = await t
        .request()
        .post(`${API}/auth/password/forgot`)
        .set(browser)
        .send(body);
      expect(response.status).toBe(422);
    },
  );
});

describe('POST /auth/password/reset', () => {
  it('sets the new password, revokes every session and works exactly once', async () => {
    const user = await newUser();
    const sessionA = await signIn(t, user.email);
    const sessionB = await signIn(t, user.email);
    const token = await resetTokenFor(user);

    const response = await reset(token, NEW_PASSWORD);
    expect(response.status).toBe(204);
    expect(response.headers['set-cookie']).toBeUndefined(); // a reset does not sign anyone in

    expect((await sessionA.get(`${API}/auth/me`)).status).toBe(401);
    expect((await sessionB.get(`${API}/auth/me`)).status).toBe(401);
    expect((await login(user.email, PASSWORD)).status).toBe(401);
    expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);

    const again = await reset(token, 'yet-another-passphrase-7');
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('TOKEN_INVALID');
    expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);

    const audit = await t.db.owner.query<{ after: unknown }>(
      `SELECT after FROM audit_logs WHERE actor_user_id = $1 AND action = 'auth.password_reset_completed'`,
      [user.id],
    );
    expect(audit.rows).toEqual([{ after: { sessions_revoked: 2 } }]);
  });

  it('a weak password does NOT consume the token', async () => {
    const user = await newUser();
    const token = await resetTokenFor(user);

    const weak = await reset(token, 'short');
    expect(weak.status).toBe(422);
    expect(weak.body.error).toMatchObject({
      code: 'WEAK_PASSWORD',
      details: { violations: ['too_short'] },
    });

    expect((await reset(token, NEW_PASSWORD)).status).toBe(204);
  });

  it('a password equal to the e-mail does NOT consume the token either (checked inside the transaction)', async () => {
    const user = await createUser(t, 'reset.equals.email@example.test');
    const token = await resetTokenFor(user);

    const response = await reset(token, 'Reset.Equals.Email@example.test');
    expect(response.status).toBe(422);
    expect(response.body.error.details.violations).toEqual(['equals_email']);
    const stored = await t.db.owner.query<{ used_at: Date | null }>(
      `SELECT used_at FROM password_reset_tokens WHERE user_id = $1`,
      [user.id],
    );
    expect(stored.rows[0]?.used_at).toBeNull();

    expect((await reset(token, NEW_PASSWORD)).status).toBe(204);
  });

  it('refuses an unknown, malformed or expired token with the same answer', async () => {
    const user = await newUser();
    const token = await resetTokenFor(user);
    await t.db.owner.query(
      `UPDATE password_reset_tokens SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 minute' WHERE user_id = $1`,
      [user.id],
    );
    const expired = await reset(token, NEW_PASSWORD);
    const unknown = await reset('B'.repeat(43), NEW_PASSWORD);
    for (const response of [expired, unknown]) {
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe('TOKEN_INVALID');
    }
    const malformed = await reset('too-short', NEW_PASSWORD);
    expect(malformed.status).toBe(422);
    expect((await login(user.email, PASSWORD)).status).toBe(200); // nothing changed
  });

  it('the link stops working after 60 minutes', async () => {
    const user = await newUser();
    const token = await resetTokenFor(user);
    // The link lives for exactly 60 minutes from its creation...
    const lifetime = await t.db.owner.query<{ minutes: string }>(
      `SELECT extract(epoch FROM expires_at - created_at) / 60 AS minutes
         FROM password_reset_tokens WHERE user_id = $1`,
      [user.id],
    );
    expect(Number(lifetime.rows[0]?.minutes)).toBe(60);
    // ...and the expiry is enforced by the DATABASE clock, so age the row
    // (relative to the database's now(), whatever the test clock says).
    await t.db.owner.query(
      `UPDATE password_reset_tokens
          SET created_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute'
        WHERE user_id = $1`,
      [user.id],
    );
    expect((await reset(token, NEW_PASSWORD)).status).toBe(400);
  });

  it('5 simultaneous resets with one token: exactly one succeeds', async () => {
    const user = await newUser();
    const token = await resetTokenFor(user);
    const passwords = Array.from({ length: 5 }, (_, index) => `concurrent-passphrase-${index}`);
    const responses = await Promise.all(passwords.map((password) => reset(token, password)));
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([204, 400, 400, 400, 400]);

    const winner = passwords[responses.findIndex((response) => response.status === 204)] ?? '';
    expect((await login(user.email, winner)).status).toBe(200);
    for (const password of passwords.filter((candidate) => candidate !== winner)) {
      expect((await login(user.email, password)).status).toBe(401);
    }
  });

  it('unlocks an account that was locked by failed logins', async () => {
    const user = await newUser();
    for (let attempt = 1; attempt <= 10; attempt += 1)
      await login(user.email, 'wrong-password-123');
    expect((await login(user.email, PASSWORD)).status).toBe(401);
    const token = await resetTokenFor(user);
    expect((await reset(token, NEW_PASSWORD)).status).toBe(204);
    expect((await login(user.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('a token issued before the account was disabled is worthless', async () => {
    const user = await newUser();
    const token = await resetTokenFor(user);
    await t.db.owner.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [user.id]);
    const response = await reset(token, NEW_PASSWORD);
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('TOKEN_INVALID');
  });

  it('a session or invitation token is not a reset token', async () => {
    const user = await newUser();
    const loginResponse = await login(user.email, PASSWORD);
    const cookie = (loginResponse.headers['set-cookie'] as unknown as string[])[0] ?? '';
    const sessionToken = /tf_session=([^;]+)/.exec(cookie)?.[1] ?? '';
    expect(sessionToken).toHaveLength(43);
    expect((await reset(sessionToken, NEW_PASSWORD)).status).toBe(400);
  });
});
