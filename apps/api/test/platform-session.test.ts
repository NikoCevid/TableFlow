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
  setCookieHeader,
  signIn,
} from './support/harness.ts';

/**
 * A-214, 8: a platform administrator's session is stricter than a waiter's or
 * an owner's. Its cookie has no expiry (the browser forgets it when it
 * closes), it ends after 30 minutes without a request and after 8 hours
 * whatever happens. Waiters and owners keep the deployment's limits (here
 * 12 hours idle, 7 days in all) and a cookie that lasts.
 */
let t: TestApp;
let venue: VenueWithUsers;

beforeAll(async () => {
  t = await createTestApp({ database: 'platform_session' });
  venue = await createVenue(t, 'PlatformSession');
});

afterAll(async () => {
  await t.close();
});

const login = (email: string) =>
  t.request().post(`${API}/auth/login`).set(browser).send({ email, password: PASSWORD });
const me = (agent: supertest.Agent) => agent.get(`${API}/auth/me`);

async function expectExpired(agent: supertest.Agent, label: string): Promise<void> {
  const response = await me(agent);
  expect(response.status, label).toBe(401);
  expect(response.body.error.code, label).toBe('SESSION_EXPIRED');
}

describe("a platform administrator's session (A-214, 8)", () => {
  it('its cookie has no expiry: the browser forgets it when it closes', async () => {
    const response = await login(venue.platform.email);
    expect(response.status).toBe(200);
    const cookie = setCookieHeader(response);
    expect(cookie).toMatch(/tf_session=[^;]+;/);
    expect(cookie).not.toMatch(/Expires=/i);
    expect(cookie).not.toMatch(/Max-Age=/i);
    expect(cookie).toMatch(/HttpOnly/);
  });

  it("a waiter's and an owner's cookie still lasts until the absolute limit", async () => {
    for (const email of [venue.waiter.email, venue.owner.email]) {
      const response = await login(email);
      expect(response.status).toBe(200);
      const expires = /Expires=([^;]+)/i.exec(setCookieHeader(response))?.[1];
      expect(expires, email).toBeDefined();
      const days = (Date.parse(expires ?? '') - t.clock.now().getTime()) / 86_400_000;
      expect(days, email).toBeGreaterThan(6.9);
    }
  });

  it('ends after 30 minutes without a request; a request within them slides it on', async () => {
    const agent = await signIn(t, venue.platform.email);
    for (let i = 0; i < 4; i += 1) {
      t.clock.advanceMinutes(29);
      expect((await me(agent)).status, `after ${String((i + 1) * 29)} min`).toBe(200);
    }
    t.clock.advanceMinutes(31);
    await expectExpired(agent, '31 minutes of silence');
  });

  it('ends after 8 hours however active it is', async () => {
    const agent = await signIn(t, venue.platform.email);
    for (let minutes = 20; minutes < 8 * 60; minutes += 20) {
      t.clock.advanceMinutes(20);
      expect((await me(agent)).status, `after ${String(minutes)} min`).toBe(200);
    }
    // 7 h 40 min now; 8 h 1 min after the sign-in it is over.
    t.clock.advanceMinutes(21);
    await expectExpired(agent, '8 h 1 min');
  });

  it('a waiter is not signed out after 31 idle minutes, nor after 8 active hours', async () => {
    const agent = await signIn(t, venue.waiter.email);
    t.clock.advanceMinutes(31);
    expect((await me(agent)).status).toBe(200);
    for (let hours = 0; hours < 9; hours += 1) {
      t.clock.advanceMinutes(60);
      expect((await me(agent)).status, `after ${String(hours + 1)} h`).toBe(200);
    }
  });

  it('a user made a platform administrator after signing in gets its limits at once', async () => {
    const user = await createUser(t, 'promoted-platform@example.test', 'Promaknut');
    const idle = await signIn(t, user.email);
    const old = await signIn(t, user.email);
    // The second session stays active for 8 hours as an ordinary user.
    for (let hours = 0; hours < 8; hours += 1) {
      t.clock.advanceMinutes(25);
      expect((await me(old)).status).toBe(200);
      t.clock.advanceMinutes(35);
      expect((await me(old)).status).toBe(200);
    }
    await t.db.owner.query(`UPDATE users SET is_platform_admin = true WHERE id = $1`, [user.id]);
    // 8 hours since its last request: past the platform's idle limit.
    await expectExpired(idle, 'idle since the promotion');
    // Active, but older than 8 hours.
    t.clock.advanceMinutes(1);
    await expectExpired(old, 'older than 8 hours');
  });

  it('writes its activity at most once a minute, so 30 minutes are kept to the minute', async () => {
    const user = await createUser(t, 'touch-platform@example.test', 'Dodir', {
      platformAdmin: true,
    });
    const agent = await signIn(t, user.email);
    const lastSeen = async () =>
      (
        await t.db.owner.query<{ last_seen_at: Date; expires_at: Date }>(
          `SELECT last_seen_at, expires_at FROM user_sessions WHERE user_id = $1`,
          [user.id],
        )
      ).rows[0];
    const initial = await lastSeen();
    // Within the minute: nothing is written.
    t.clock.advanceMinutes(0.5);
    await me(agent);
    expect(await lastSeen()).toEqual(initial);
    t.clock.advanceMinutes(1.5);
    await me(agent);
    const touched = await lastSeen();
    const moved = (touched?.last_seen_at.getTime() ?? 0) - (initial?.last_seen_at.getTime() ?? 0);
    expect(moved).toBeGreaterThanOrEqual(120_000);
    expect(moved).toBeLessThan(130_000);
    expect(touched?.expires_at.getTime()).toBe(
      (touched?.last_seen_at.getTime() ?? 0) + 30 * 60_000,
    );
  });
});
