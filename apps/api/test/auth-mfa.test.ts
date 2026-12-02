import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type supertest from 'supertest';
import { type RouteInfo, listRoutes } from '../src/common/security/route-catalog.ts';
import { uuidv7 } from '@tableflow/shared';
import { sha256Hex } from '../src/common/security/tokens.ts';
import {
  API,
  PASSWORD,
  type TestApp,
  type TestUser,
  type VenueWithUsers,
  addMember,
  auditActions,
  browser,
  createTestApp,
  createUser,
  createVenue,
  signIn,
  totpCode,
  waitForBlockedStatement,
} from './support/harness.ts';

let t: TestApp;
let venue: VenueWithUsers;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({
    database: 'auth_mfa',
    mfaEnforcement: true,
    rateLimits: { mfaVerifyPerSession: { limit: 5, windowSeconds: 300 } },
  });
  venue = await createVenue(t, 'A');
});

afterAll(async () => {
  await t.close();
});

type Agent = supertest.Agent;
const me = async (agent: Agent) =>
  (await agent.get(`${API}/auth/me`)).body as {
    mfa: { state: string; enrolled: boolean; required: boolean };
    memberships: unknown[];
  };
const verify = (agent: Agent, body: Record<string, string>) =>
  agent.post(`${API}/auth/mfa/verify`).set(browser).send(body);

/** A new MANAGER of the venue (a second factor is optional for the role since A-192). */
async function newManager(): Promise<TestUser> {
  counter += 1;
  const user = await createUser(t, `manager${counter}@example.test`, `Manager ${counter}`);
  await addMember(t, venue.venueId, user.id, 'MANAGER');
  return user;
}

/** A new platform administrator: the one account that must have a second factor. */
async function newAdmin(): Promise<TestUser> {
  counter += 1;
  return createUser(t, `admin${counter}@example.test`, `Admin ${counter}`, {
    platformAdmin: true,
  });
}

/** Enrols the user and returns the secret, the recovery codes and the (verified) agent. */
async function enrol(
  user: TestUser,
): Promise<{ agent: Agent; secret: string; recoveryCodes: string[] }> {
  const agent = await signIn(t, user.email);
  const start = await agent.post(`${API}/auth/mfa/enroll/start`).set(browser);
  expect(start.status).toBe(200);
  const secret = start.body.secret as string;
  const confirm = await agent
    .post(`${API}/auth/mfa/enroll/confirm`)
    .set(browser)
    .send({ code: totpCode(t, secret) });
  expect(confirm.status).toBe(200);
  // Move two full steps past the one just used, so that neither the current
  // nor the previous step of a later code is a replay of the enrolment code.
  t.clock.advance(61_000);
  return { agent, secret, recoveryCodes: confirm.body.recoveryCodes as string[] };
}

describe('MFA is mandatory only for platform administrators (A-192)', () => {
  it('an owner and a manager sign in with e-mail and password alone', async () => {
    for (const person of [venue.owner, venue.manager]) {
      const agent = await signIn(t, person.email);
      const view = await me(agent);
      expect(view.mfa).toEqual({ state: 'NOT_REQUIRED', enrolled: false, required: false });
      expect(view.memberships.length).toBeGreaterThan(0);
      for (const path of [
        `/venues`,
        `/venues/${venue.venueId}`,
        `/venues/${venue.venueId}/members`,
      ]) {
        expect((await agent.get(`${API}${path}`)).status, `${person.email} ${path}`).toBe(200);
      }
    }
  });

  it('a platform administrator without a factor gets MFA_REQUIRED for everything but enrolment', async () => {
    const admin = await newAdmin();
    const agent = await signIn(t, admin.email);
    expect(await me(agent)).toEqual({
      user: expect.any(Object),
      mfa: { state: 'ENROLLMENT_REQUIRED', enrolled: false, required: true },
      memberships: [],
    });

    for (const path of [`/venues`, `/platform/venues`, `/venues/${venue.venueId}`]) {
      const response = await agent.get(`${API}${path}`);
      expect(response.status, path).toBe(403);
      expect(response.body.error).toMatchObject({
        code: 'MFA_REQUIRED',
        details: { mfa_state: 'ENROLLMENT_REQUIRED' },
      });
    }
    const change = await agent
      .post(`${API}/auth/password/change`)
      .set(browser)
      .send({ currentPassword: PASSWORD, newPassword: 'another-long-password-1' });
    expect(change.status).toBe(403);
    expect(change.body.error.code).toBe('MFA_REQUIRED');
  });

  it('a waiter needs no second factor', async () => {
    const agent = await signIn(t, venue.waiter.email);
    expect((await me(agent)).mfa).toEqual({
      state: 'NOT_REQUIRED',
      enrolled: false,
      required: false,
    });
    expect((await agent.get(`${API}/venues/${venue.venueId}`)).status).toBe(200);
  });

  it('a platform administrator is forced to enrol', async () => {
    const admin = await createUser(t, 'platform-mfa@example.test', 'Admin', {
      platformAdmin: true,
    });
    const agent = await signIn(t, admin.email);
    expect((await me(agent)).mfa.state).toBe('ENROLLMENT_REQUIRED');
    expect((await agent.get(`${API}/platform/venues`)).body.error.code).toBe('MFA_REQUIRED');
  });

  it('a waiter promoted to manager still needs none, on the next request of the same session', async () => {
    const user = await createUser(t, 'promoted@example.test');
    const memberId = await addMember(t, venue.venueId, user.id, 'WAITER');
    const agent = await signIn(t, user.email);
    expect((await agent.get(`${API}/venues/${venue.venueId}`)).status).toBe(200);

    await t.db.owner.query(`UPDATE venue_members SET role = 'MANAGER' WHERE id = $1`, [memberId]);
    expect((await agent.get(`${API}/venues/${venue.venueId}`)).status).toBe(200);
    expect((await me(agent)).mfa.required).toBe(false);
  });

  it('logout and me stay available while the factor is pending', async () => {
    const agent = await signIn(t, (await newAdmin()).email);
    expect((await agent.get(`${API}/auth/me`)).status).toBe(200);
    expect((await agent.post(`${API}/auth/logout`).set(browser)).status).toBe(204);
  });
});

describe('a pending second factor blocks every route except the reviewed few (generated from the routes)', () => {
  const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  const RANDOM_ID = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';
  const call = (agent: Agent, route: RouteInfo) => {
    const url = `${API}${route.path.replace(':venueId', venue.venueId).replace(/:[A-Za-z]+/g, RANDOM_ID)}`;
    const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
    const request = agent[method](url).set(browser);
    return STATE_CHANGING.has(route.method) ? request.send({}) : request;
  };

  it.each(['ENROLLMENT_REQUIRED', 'VERIFICATION_REQUIRED'] as const)('%s', async (state) => {
    // Enrolment is forced on a platform administrator only; verification on
    // anyone who turned a factor on (here a manager, for whom it is optional).
    const user = state === 'ENROLLMENT_REQUIRED' ? await newAdmin() : await newManager();
    if (state === 'VERIFICATION_REQUIRED') await enrol(user);
    // Staff routes only: guest routes and a kitchen device's own routes (A-205 phase 2e) do not
    // look at a staff session at all (see rbac.test.ts).
    const routes = listRoutes(t.app).filter(
      (route) =>
        route.policy !== undefined &&
        route.policy.kind !== 'public' &&
        route.policy.kind !== 'guest' &&
        route.policy.kind !== 'device',
    );
    const blocked = routes.filter((route) => !route.allowPendingMfa);
    const open = routes.filter((route) => route.allowPendingMfa && route.path !== '/auth/logout');
    expect(blocked.length).toBeGreaterThan(10);

    const agent = await signIn(t, user.email);
    expect((await me(agent)).mfa.state).toBe(state);
    for (const route of blocked) {
      const response = await call(agent, route);
      expect(response.status, `${route.method} ${route.path}`).toBe(403);
      expect(response.body.error, `${route.method} ${route.path}`).toMatchObject({
        code: 'MFA_REQUIRED',
        details: { mfa_state: state },
      });
    }
    for (const route of open) {
      const response = await call(agent, route);
      expect(response.body?.error?.code, `${route.method} ${route.path}`).not.toBe('MFA_REQUIRED');
    }
  });
});

describe('enrolment', () => {
  it('returns the secret and an otpauth URI once, and stores the secret only encrypted', async () => {
    const user = await newManager();
    const agent = await signIn(t, user.email);
    const start = await agent.post(`${API}/auth/mfa/enroll/start`).set(browser);
    expect(start.status).toBe(200);
    const { secret, otpauthUri } = start.body as { secret: string; otpauthUri: string };
    expect(secret).toMatch(/^[A-Z2-7]{32}$/); // 160-bit base32
    expect(otpauthUri).toContain('otpauth://totp/TableFlow:');
    expect(otpauthUri).toContain(encodeURIComponent(user.email));
    expect(otpauthUri).toContain(`secret=${secret}`);
    expect(otpauthUri).toMatch(/algorithm=SHA1/);
    expect(otpauthUri).toMatch(/digits=6/);
    expect(otpauthUri).toMatch(/period=30/);

    const stored = await t.db.owner.query<{ secret_encrypted: string; confirmed_at: Date | null }>(
      `SELECT secret_encrypted, confirmed_at FROM mfa_factors WHERE user_id = $1`,
      [user.id],
    );
    expect(stored.rows[0]?.confirmed_at).toBeNull();
    expect(stored.rows[0]?.secret_encrypted).toMatch(
      // v2 envelope (A-171): key id, IV, ciphertext, tag.
      /^v2\.[0-9a-f]{16}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/,
    );
    expect(stored.rows[0]?.secret_encrypted).not.toContain(secret);
    // Still pending: an optional factor asks for nothing until it is confirmed.
    expect((await me(agent)).mfa).toEqual({
      state: 'NOT_REQUIRED',
      enrolled: false,
      required: false,
    });
  });

  it('a wrong code does not confirm; the right one does and returns 10 recovery codes', async () => {
    const user = await newManager();
    const agent = await signIn(t, user.email);
    const secret = (await agent.post(`${API}/auth/mfa/enroll/start`).set(browser)).body
      .secret as string;

    const wrong = await agent
      .post(`${API}/auth/mfa/enroll/confirm`)
      .set(browser)
      .send({ code: '000000' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('MFA_INVALID_CODE');
    expect((await me(agent)).mfa.state).toBe('NOT_REQUIRED');

    const confirm = await agent
      .post(`${API}/auth/mfa/enroll/confirm`)
      .set(browser)
      .send({ code: totpCode(t, secret) });
    expect(confirm.status).toBe(200);
    const codes = confirm.body.recoveryCodes as string[];
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);

    // The enrolling session is verified at once, and the venue is now reachable.
    expect(await me(agent)).toMatchObject({
      mfa: { state: 'VERIFIED', enrolled: true, required: false },
    });
    expect((await agent.get(`${API}/venues/${venue.venueId}/members`)).status).toBe(200);

    // Recovery codes are stored as SHA-256, never as issued.
    const stored = await t.db.owner.query<{ code_hash: string }>(
      `SELECT code_hash FROM mfa_recovery_codes WHERE user_id = $1`,
      [user.id],
    );
    expect(stored.rows).toHaveLength(10);
    for (const row of stored.rows) {
      expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(codes).not.toContain(row.code_hash);
    }
    expect(
      await auditActions(t, `actor_user_id = $1 AND action LIKE 'auth.mfa%'`, [user.id]),
    ).toEqual(['auth.mfa_failed', 'auth.mfa_enabled']);
  });

  it('restarting enrolment replaces the pending secret: the old one no longer confirms', async () => {
    const user = await newManager();
    const agent = await signIn(t, user.email);
    const first = (await agent.post(`${API}/auth/mfa/enroll/start`).set(browser)).body
      .secret as string;
    const second = (await agent.post(`${API}/auth/mfa/enroll/start`).set(browser)).body
      .secret as string;
    expect(second).not.toBe(first);

    const withOld = await agent
      .post(`${API}/auth/mfa/enroll/confirm`)
      .set(browser)
      .send({ code: totpCode(t, first) });
    expect(withOld.status).toBe(401);
    const withNew = await agent
      .post(`${API}/auth/mfa/enroll/confirm`)
      .set(browser)
      .send({ code: totpCode(t, second) });
    expect(withNew.status).toBe(200);
  });

  it('a confirmed factor cannot be replaced or confirmed again', async () => {
    const user = await newManager();
    const { agent, secret } = await enrol(user);
    const restart = await agent.post(`${API}/auth/mfa/enroll/start`).set(browser);
    expect(restart.status).toBe(409);
    expect(restart.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'mfa_already_enrolled' },
    });
    const again = await agent
      .post(`${API}/auth/mfa/enroll/confirm`)
      .set(browser)
      .send({ code: totpCode(t, secret) });
    expect(again.status).toBe(409);
    const stored = await t.db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM mfa_recovery_codes WHERE user_id = $1`,
      [user.id],
    );
    expect(stored.rows[0]?.n).toBe('10'); // no second batch of codes
  });

  it('confirming without starting is refused', async () => {
    const user = await newManager();
    const agent = await signIn(t, user.email);
    const response = await agent
      .post(`${API}/auth/mfa/enroll/confirm`)
      .set(browser)
      .send({ code: '123456' });
    expect(response.status).toBe(409);
    expect(response.body.error.details.reason).toBe('mfa_enrollment_not_started');
  });

  it.each([
    {},
    { code: '12345' },
    { code: 'abcdef' },
    { code: 123456 },
    { code: '123456', extra: 1 },
  ])('rejects malformed confirmation body %j', async (body) => {
    const user = await newManager();
    const agent = await signIn(t, user.email);
    await agent.post(`${API}/auth/mfa/enroll/start`).set(browser);
    const response = await agent.post(`${API}/auth/mfa/enroll/confirm`).set(browser).send(body);
    expect(response.status).toBe(422);
  });
});

describe('verification', () => {
  it('a new session of an enrolled user must verify before anything is reachable', async () => {
    const user = await newManager();
    const { secret } = await enrol(user);

    const agent = await signIn(t, user.email);
    expect(await me(agent)).toMatchObject({
      mfa: { state: 'VERIFICATION_REQUIRED', enrolled: true },
      memberships: [],
    });
    const blocked = await agent.get(`${API}/venues/${venue.venueId}`);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.details.mfa_state).toBe('VERIFICATION_REQUIRED');

    const wrong = await verify(agent, { code: '000000' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('MFA_INVALID_CODE');
    expect((await me(agent)).mfa.state).toBe('VERIFICATION_REQUIRED');

    expect((await verify(agent, { code: totpCode(t, secret) })).status).toBe(204);
    expect((await me(agent)).mfa.state).toBe('VERIFIED');
    expect((await agent.get(`${API}/venues/${venue.venueId}`)).status).toBe(200);
  });

  it('verification belongs to one session: another session of the same user is still locked', async () => {
    const user = await newManager();
    const { secret } = await enrol(user);
    const first = await signIn(t, user.email);
    const second = await signIn(t, user.email);
    expect((await verify(first, { code: totpCode(t, secret) })).status).toBe(204);
    expect((await me(first)).mfa.state).toBe('VERIFIED');
    expect((await me(second)).mfa.state).toBe('VERIFICATION_REQUIRED');
  });

  it('a code cannot be replayed, not even in another session within the same 30 seconds', async () => {
    const user = await newManager();
    const { secret } = await enrol(user);
    const code = totpCode(t, secret);

    const first = await signIn(t, user.email);
    expect((await verify(first, { code })).status).toBe(204);

    const second = await signIn(t, user.email);
    const replay = await verify(second, { code });
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('MFA_INVALID_CODE');
    expect((await me(second)).mfa.state).toBe('VERIFICATION_REQUIRED');

    // The next time step yields a new code, which works.
    t.clock.advance(30_000);
    expect((await verify(second, { code: totpCode(t, secret) })).status).toBe(204);
  });

  it('two simultaneous verifications with the same code: exactly one succeeds', async () => {
    const user = await newManager();
    const { secret } = await enrol(user);
    const agents = await Promise.all([
      signIn(t, user.email),
      signIn(t, user.email),
      signIn(t, user.email),
    ]);
    const code = totpCode(t, secret);
    const statuses = (await Promise.all(agents.map((agent) => verify(agent, { code })))).map(
      (response) => response.status,
    );
    expect(statuses.sort()).toEqual([204, 401, 401]);
  });

  it('accepts the previous and the next time step, and nothing further (window of 1)', async () => {
    const cases: [number, number][] = [
      [-2, 401],
      [2, 401],
      [-1, 204],
      [1, 204],
    ];
    for (const [offset, expected] of cases) {
      const user = await newManager();
      const { secret } = await enrol(user);
      const agent = await signIn(t, user.email);
      expect(
        (await verify(agent, { code: totpCode(t, secret, offset) })).status,
        `offset ${offset}`,
      ).toBe(expected);
    }
  });

  it('after a newer step was accepted, an older (still in-window) code is refused', async () => {
    const user = await newManager();
    const { secret } = await enrol(user);
    const older = totpCode(t, secret, -1);
    const current = totpCode(t, secret, 0);

    const first = await signIn(t, user.email);
    expect((await verify(first, { code: current })).status).toBe(204);
    const second = await signIn(t, user.email);
    expect((await verify(second, { code: older })).status).toBe(401);
  });

  it('a code of another user does not work', async () => {
    const alice = await newManager();
    const bob = await newManager();
    const aliceMfa = await enrol(alice);
    await enrol(bob);
    const bobAgent = await signIn(t, bob.email);
    expect((await verify(bobAgent, { code: totpCode(t, aliceMfa.secret) })).status).toBe(401);
  });

  it.each([
    {},
    { code: '123456', recoveryCode: 'ABCDE-FGHJK' },
    { code: '12345' },
    { recoveryCode: '' },
    { token: '123456' },
  ])('rejects malformed verification body %j', async (body) => {
    const user = await newManager();
    await enrol(user);
    const agent = await signIn(t, user.email);
    expect((await verify(agent, body as Record<string, string>)).status).toBe(422);
  });

  it('is rate limited per session', async () => {
    const user = await newManager();
    await enrol(user);
    const agent = await signIn(t, user.email);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await verify(agent, { code: '000000' })).status).toBe(401);
    }
    const limited = await verify(agent, { code: '000000' });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
  });

  it('a secret copied onto another user does not decrypt (bound to the user id), and the error leaks nothing', async () => {
    const alice = await newManager();
    const bob = await newManager();
    await enrol(alice);
    const bobMfa = await enrol(bob);
    // An attacker with database write access swaps in a secret they know. The
    // confirmed-factor trigger forbids UPDATE, so simulate a restored/forged row.
    await t.db.owner.query(`ALTER TABLE mfa_factors DISABLE TRIGGER mfa_factors_before_update`);
    await t.db.owner.query(
      `UPDATE mfa_factors SET secret_encrypted = (SELECT secret_encrypted FROM mfa_factors WHERE user_id = $1) WHERE user_id = $2`,
      [alice.id, bob.id],
    );
    await t.db.owner.query(`ALTER TABLE mfa_factors ENABLE TRIGGER mfa_factors_before_update`);

    const agent = await signIn(t, bob.email);
    const response = await verify(agent, { code: totpCode(t, bobMfa.secret) });
    expect(response.status).toBe(500);
    expect(response.body.error).toMatchObject({ code: 'INTERNAL_ERROR', details: {} });
    expect(JSON.stringify(response.body)).not.toMatch(/decipher|auth|tag|stack|at /i);
    expect((await me(agent)).mfa.state).toBe('VERIFICATION_REQUIRED');
  });
});

describe('second-factor lockout (database, works without Redis)', () => {
  const factorState = async (userId: string) =>
    (
      await t.db.owner.query<{ failed_attempts: number; locked: boolean }>(
        `SELECT failed_attempts, locked_until IS NOT NULL AS locked FROM mfa_factors WHERE user_id = $1`,
        [userId],
      )
    ).rows[0];

  it('5 consecutive wrong codes lock the factor for 15 minutes, across sessions, for codes and recovery codes alike', async () => {
    const user = await newManager();
    const { secret, recoveryCodes } = await enrol(user);
    // Spread over two sessions: the lock belongs to the factor, not to a session.
    const first = await signIn(t, user.email);
    const second = await signIn(t, user.email);
    for (const agent of [first, first, first, second, second]) {
      expect((await verify(agent, { code: '000000' })).status).toBe(401);
    }
    expect(await factorState(user.id)).toEqual({ failed_attempts: 5, locked: true });

    const third = await signIn(t, user.email);
    const locked = await verify(third, { code: totpCode(t, secret) });
    expect(locked.status).toBe(429);
    expect(locked.body.error).toMatchObject({
      code: 'RATE_LIMITED',
      details: { reason: 'mfa_locked' },
    });
    const retryAfter = Number(locked.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(15 * 60);
    expect(locked.body.error.details.retry_after_seconds).toBe(retryAfter);
    expect((await verify(third, { recoveryCode: recoveryCodes[0] ?? '' })).status).toBe(429);
    expect((await me(third)).mfa.state).toBe('VERIFICATION_REQUIRED');
    // Refused attempts neither extend the lock nor use up the recovery code.
    expect(await factorState(user.id)).toEqual({ failed_attempts: 5, locked: true });

    t.clock.advanceMinutes(14);
    expect((await verify(third, { code: totpCode(t, secret) })).status).toBe(429);
    t.clock.advanceMinutes(2);
    expect((await verify(third, { code: totpCode(t, secret) })).status).toBe(204);
    expect(await factorState(user.id)).toEqual({ failed_attempts: 0, locked: false });
    const fourth = await signIn(t, user.email);
    t.clock.advance(61_000);
    expect((await verify(fourth, { recoveryCode: recoveryCodes[0] ?? '' })).status).toBe(204);

    const audit = await t.db.owner.query<{ method: string; n: string; announced: string }>(
      `SELECT after ->> 'method' AS method, count(*) AS n,
              count(*) FILTER (WHERE after ->> 'mfa_locked' = 'true') AS announced
         FROM audit_logs WHERE actor_user_id = $1 AND action = 'auth.mfa_failed'
        GROUP BY 1 ORDER BY 1`,
      [user.id],
    );
    expect(audit.rows).toEqual([
      { method: 'locked', n: '3', announced: '0' },
      { method: 'totp', n: '5', announced: '1' },
    ]);
  });

  it('"consecutive" means consecutive: a success resets the count', async () => {
    const user = await newManager();
    const { secret } = await enrol(user);
    for (let round = 1; round <= 2; round += 1) {
      const agent = await signIn(t, user.email);
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        expect((await verify(agent, { code: '000000' })).status).toBe(401);
      }
      expect((await verify(agent, { code: totpCode(t, secret) })).status).toBe(204);
      expect(await factorState(user.id)).toEqual({ failed_attempts: 0, locked: false });
      t.clock.advance(61_000);
    }
  });

  it('wrong recovery codes count too', async () => {
    const user = await newManager();
    await enrol(user);
    const first = await signIn(t, user.email);
    const second = await signIn(t, user.email);
    for (const agent of [first, first, first, second, second]) {
      expect((await verify(agent, { recoveryCode: 'AAAAA-AAAAA' })).status).toBe(401);
    }
    expect(await factorState(user.id)).toEqual({ failed_attempts: 5, locked: true });
  });

  it('a burst of 20 simultaneous wrong codes gets exactly 5 evaluated', async () => {
    const user = await newManager();
    await enrol(user);
    // 5 sessions x 4 requests: below the per-session rate limit, so only the
    // database lock can be what stops them.
    const agents = await Promise.all(Array.from({ length: 5 }, () => signIn(t, user.email)));
    const responses = await Promise.all(
      agents.flatMap((agent) => Array.from({ length: 4 }, () => verify(agent, { code: '000000' }))),
    );
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([...Array(5).fill(401), ...Array(15).fill(429)]);
    expect(await factorState(user.id)).toEqual({ failed_attempts: 5, locked: true });
  });

  it('after a lock expires, one more failure starts a fresh count', async () => {
    const user = await newManager();
    const { secret } = await enrol(user);
    const first = await signIn(t, user.email);
    for (let attempt = 1; attempt <= 5; attempt += 1) await verify(first, { code: '000000' });
    t.clock.advanceMinutes(16);
    const second = await signIn(t, user.email);
    expect((await verify(second, { code: '000000' })).status).toBe(401);
    expect(await factorState(user.id)).toEqual({ failed_attempts: 1, locked: false });
    expect((await verify(second, { code: totpCode(t, secret) })).status).toBe(204);
  });

  it('a user without a confirmed factor is not "locked", just refused', async () => {
    const user = await newManager();
    const agent = await signIn(t, user.email);
    for (let attempt = 1; attempt <= 7; attempt += 1) {
      const response = await verify(agent, { code: '000000' });
      if (attempt <= 5) expect(response.body.error.code).toBe('MFA_INVALID_CODE');
      else expect(response.status).toBe(429); // the per-session rate limit of this suite
    }
  });
});

describe('enrolment under concurrency', () => {
  it('a secret swapped in by a concurrent restart is never confirmed by a code checked against the old one', async () => {
    const user = await newManager();
    const agent = await signIn(t, user.email);
    const start = await agent.post(`${API}/auth/mfa/enroll/start`).set(browser);
    const firstSecret = start.body.secret as string;
    // Any other well-formed ciphertext will do as "the secret of the restart".
    const donor = await newManager();
    await (await signIn(t, donor.email)).post(`${API}/auth/mfa/enroll/start`).set(browser);
    const other = (
      await t.db.owner.query<{ secret_encrypted: string }>(
        `SELECT secret_encrypted FROM mfa_factors WHERE user_id = $1`,
        [donor.id],
      )
    ).rows[0]?.secret_encrypted;
    expect(other).toBeDefined();

    // Hold the row lock: the confirmation reads the factor (not blocked), then
    // blocks on its guarded UPDATE. While it waits, the secret changes.
    const blocker = await t.db.owner.connect();
    let pending: Promise<supertest.Response> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query(`SELECT 1 FROM mfa_factors WHERE user_id = $1 FOR UPDATE`, [user.id]);
      pending = agent
        .post(`${API}/auth/mfa/enroll/confirm`)
        .set(browser)
        .send({ code: totpCode(t, firstSecret) })
        .then((response) => response);
      await waitForBlockedStatement(t);
      await blocker.query(`UPDATE mfa_factors SET secret_encrypted = $2 WHERE user_id = $1`, [
        user.id,
        other,
      ]);
      await blocker.query('COMMIT');

      const response = await pending;
      expect(response.status).toBe(409);
      expect(response.body.error.details).toEqual({ reason: 'mfa_enrollment_changed' });
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
      // Never leave the request in flight, whatever failed above.
      await pending?.catch(() => undefined);
    }
    const factor = await t.db.owner.query<{ confirmed_at: Date | null }>(
      `SELECT confirmed_at FROM mfa_factors WHERE user_id = $1`,
      [user.id],
    );
    expect(factor.rows[0]?.confirmed_at).toBeNull();
    expect(
      (await t.db.owner.query(`SELECT 1 FROM mfa_recovery_codes WHERE user_id = $1`, [user.id]))
        .rowCount,
    ).toBe(0);
    expect((await me(agent)).mfa.state).toBe('NOT_REQUIRED');
  });
});

describe('accepting an invitation as an existing user (A-192: no step for a second factor)', () => {
  it('answers with the NEW state of the session: a manager now, still no second factor, the venue listed', async () => {
    counter += 1;
    const other = await createVenue(t, `Promo${String(counter)}`);
    const user = await createUser(t, `promoted${String(counter)}@example.test`);
    await addMember(t, venue.venueId, user.id, 'WAITER');
    const agent = await signIn(t, user.email);
    expect((await me(agent)).mfa.state).toBe('NOT_REQUIRED');

    const token = 'I'.repeat(43);
    await t.db.owner.query(
      `INSERT INTO venue_invitations (id, venue_id, email, role, token_hash, invited_by_user_id, expires_at)
       VALUES ($1, $2, $3, 'MANAGER', $4, $5, now() + interval '1 day')`,
      [uuidv7(), other.venueId, user.email, sha256Hex(token), other.owner.id],
    );
    const response = await agent
      .post(`${API}/auth/invitations/accept-existing`)
      .set(browser)
      .send({ token });
    expect(response.status).toBe(200);
    expect(response.body.mfa).toEqual({
      state: 'NOT_REQUIRED',
      enrolled: false,
      required: false,
    });
    expect(response.body.memberships).toContainEqual(
      expect.objectContaining({ venueId: other.venueId, role: 'MANAGER' }),
    );
    expect(response.body).toEqual(await me(agent));
  });
});

describe('recovery codes', () => {
  it('a recovery code verifies the session once, typed in any reasonable way', async () => {
    const user = await newManager();
    const { recoveryCodes } = await enrol(user);
    const [first = '', second = ''] = recoveryCodes;

    const agent = await signIn(t, user.email);
    expect(
      (await verify(agent, { recoveryCode: first.toLowerCase().replace('-', ' ') })).status,
    ).toBe(204);
    expect((await me(agent)).mfa.state).toBe('VERIFIED');

    // Single use.
    const other = await signIn(t, user.email);
    const reused = await verify(other, { recoveryCode: first });
    expect(reused.status).toBe(401);
    expect(reused.body.error.code).toBe('MFA_INVALID_CODE');
    // The remaining codes still work.
    expect((await verify(other, { recoveryCode: second })).status).toBe(204);

    const audit = await t.db.owner.query<{ after: unknown }>(
      `SELECT after FROM audit_logs WHERE actor_user_id = $1 AND action = 'auth.mfa_recovery_used' ORDER BY created_at, id`,
      [user.id],
    );
    expect(audit.rows.map((row) => row.after)).toEqual([
      { recovery_codes_remaining: 9 },
      { recovery_codes_remaining: 8 },
    ]);
  });

  it('two simultaneous uses of one recovery code: exactly one succeeds', async () => {
    const user = await newManager();
    const { recoveryCodes } = await enrol(user);
    const agents = await Promise.all([
      signIn(t, user.email),
      signIn(t, user.email),
      signIn(t, user.email),
    ]);
    const statuses = (
      await Promise.all(
        agents.map((agent) => verify(agent, { recoveryCode: recoveryCodes[0] ?? '' })),
      )
    ).map((response) => response.status);
    expect(statuses.sort()).toEqual([204, 401, 401]);
  });

  it('a recovery code of another user, or a made-up one, is refused', async () => {
    const alice = await newManager();
    const bob = await newManager();
    const aliceMfa = await enrol(alice);
    await enrol(bob);
    const bobAgent = await signIn(t, bob.email);
    expect((await verify(bobAgent, { recoveryCode: aliceMfa.recoveryCodes[0] ?? '' })).status).toBe(
      401,
    );
    expect((await verify(bobAgent, { recoveryCode: 'AAAAA-AAAAA' })).status).toBe(401);
    expect((await verify(bobAgent, { recoveryCode: 'not a code at all' })).status).toBe(401);
    // Alice's code was not burnt by Bob's attempt.
    const aliceAgent = await signIn(t, alice.email);
    expect(
      (await verify(aliceAgent, { recoveryCode: aliceMfa.recoveryCodes[0] ?? '' })).status,
    ).toBe(204);
  });
});

describe('an optional second factor (A-192)', () => {
  const disable = (agent: Agent, body: Record<string, unknown>) =>
    agent.post(`${API}/auth/mfa/disable`).set(browser).send(body);
  const factors = async (userId: string) =>
    Number(
      (
        await t.db.owner.query<{ n: string }>(
          `SELECT (SELECT count(*) FROM mfa_factors WHERE user_id = $1)
                + (SELECT count(*) FROM mfa_recovery_codes WHERE user_id = $1) AS n`,
          [userId],
        )
      ).rows[0]?.n,
    );

  it('once a manager turned it on, every new sign-in asks for the code', async () => {
    const user = await newManager();
    await enrol(user);
    const agent = await signIn(t, user.email);
    expect((await me(agent)).mfa).toEqual({
      state: 'VERIFICATION_REQUIRED',
      enrolled: true,
      required: false,
    });
    expect((await agent.get(`${API}/venues/${venue.venueId}`)).body.error.code).toBe(
      'MFA_REQUIRED',
    );
  });

  it('turning it off takes the password and a current code; other sessions end', async () => {
    const user = await newManager();
    const { agent, secret } = await enrol(user);
    const other = await signIn(t, user.email);

    const wrongPassword = await disable(agent, {
      password: 'not-the-password',
      code: totpCode(t, secret),
    });
    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.body.error.code).toBe('INVALID_CREDENTIALS');
    const wrongCode = await disable(agent, { password: PASSWORD, code: '000000' });
    expect(wrongCode.status).toBe(401);
    expect(wrongCode.body.error.code).toBe('MFA_INVALID_CODE');
    expect((await disable(agent, { password: PASSWORD })).status).toBe(422);
    expect(await factors(user.id)).toBe(11);

    const code = totpCode(t, secret);
    expect((await disable(agent, { password: PASSWORD, code })).status).toBe(204);
    expect(await factors(user.id)).toBe(0);
    expect((await me(agent)).mfa).toEqual({
      state: 'NOT_REQUIRED',
      enrolled: false,
      required: false,
    });
    expect((await other.get(`${API}/auth/me`)).status).toBe(401);
    expect((await me(await signIn(t, user.email))).mfa.state).toBe('NOT_REQUIRED');
    expect(
      await auditActions(
        t,
        `actor_user_id = $1 AND action IN ('auth.mfa_disabled', 'auth.mfa_disable_failed', 'auth.mfa_failed')`,
        [user.id],
      ),
    ).toEqual(['auth.mfa_disable_failed', 'auth.mfa_failed', 'auth.mfa_disabled']);
  });

  it('a code already used cannot turn it off', async () => {
    const user = await newManager();
    const { secret } = await enrol(user);
    const agent = await signIn(t, user.email);
    const code = totpCode(t, secret);
    expect((await verify(agent, { code })).status).toBe(204);
    const replay = await disable(agent, { password: PASSWORD, code });
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('MFA_INVALID_CODE');
    expect(await factors(user.id)).toBe(11);
  });

  it("a platform administrator's factor is required and stays", async () => {
    const admin = await newAdmin();
    const { agent, secret } = await enrol(admin);
    const response = await disable(agent, { password: PASSWORD, code: totpCode(t, secret) });
    expect(response.status).toBe(409);
    expect(response.body.error.details).toEqual({ reason: 'mfa_required_for_account' });
    expect(await factors(admin.id)).toBe(11);
  });

  it('without a factor there is nothing to turn off', async () => {
    const agent = await signIn(t, venue.waiter.email);
    const response = await disable(agent, { password: PASSWORD, code: '123456' });
    expect(response.status).toBe(409);
    expect(response.body.error.details).toEqual({ reason: 'mfa_not_enrolled' });
  });
});
