import { REALTIME } from '@tableflow/types';
import supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.factory.ts';
import { createLogger } from '../src/infra/logging/logger.ts';
import { MemoryRateLimiter } from '../src/infra/rate-limit/memory-rate-limiter.ts';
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
  tokenFromLastEmail,
} from './support/harness.ts';
import { closeAllSockets, connect } from './support/realtime.ts';

/**
 * The staff session cookie over HTTPS (Q-09): `__Host-tf_session`, so the
 * browser refuses one set without Secure, with a Domain or for another path,
 * and only that name is read, by HTTP routes, by the handler that resolves
 * the session again, and by the realtime handshake.
 */
const ORIGIN = 'https://app.tableflow.example';

let t: TestApp;
let a: VenueWithUsers;

beforeAll(async () => {
  t = await createTestApp({ database: 'session_cookie' });
  a = await createVenue(t, 'Cookie');
});

afterAll(async () => {
  closeAllSockets();
  await t.close();
});

async function httpsApp(cookieDomain?: string) {
  const app = await createApp({
    env: {
      ...t.env,
      appEnv: 'staging',
      secureCookies: true,
      webOrigin: ORIGIN,
      ...(cookieDomain === undefined ? {} : { cookieDomain }),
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
  return app;
}

const login = (agent: supertest.Agent, email: string) =>
  agent.post(`${API}/auth/login`).set({ Origin: ORIGIN }).send({ email, password: PASSWORD });

describe('the staff session cookie where the browser can protect it', () => {
  it('is named __Host-tf_session over HTTPS without a cookie domain, and only that name is read', async () => {
    const app = await httpsApp();
    try {
      const url = await app.getUrl();
      const agent = supertest.agent(url);
      const signedIn = await login(agent, a.waiter.email);
      expect(signedIn.status).toBe(200);
      const header = setCookieHeader(signedIn);
      expect(header).toMatch(/^__Host-tf_session=[A-Za-z0-9_-]{43};/);
      expect(header).toContain('Secure');
      expect(header).toContain('Path=/');
      expect(header).not.toContain('Domain=');
      expect(header).toContain('HttpOnly');
      const value = /^__Host-tf_session=([^;]+)/.exec(header)?.[1] ?? '';

      const me = (cookie: string) => supertest(url).get(`${API}/auth/me`).set('Cookie', cookie);
      expect((await me(`__Host-tf_session=${value}`)).status).toBe(200);
      // A cookie a sibling subdomain could have planted is not looked at.
      expect((await me(`tf_session=${value}`)).status).toBe(401);

      // The realtime handshake reads the same name.
      const at = { ...t, baseUrl: url } as TestApp;
      const live = await connect(at, REALTIME.staffNamespace, {
        cookie: `__Host-tf_session=${value}`,
        venueId: a.venueId,
        origin: ORIGIN,
      });
      expect(live.ok).toBe(true);
      const planted = await connect(at, REALTIME.staffNamespace, {
        cookie: `tf_session=${value}`,
        venueId: a.venueId,
        origin: ORIGIN,
      });
      expect(planted).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });

      // Signing out clears the prefixed cookie.
      // (Set by hand: a cookie jar does not send a Secure cookie over plain http.)
      const out = await supertest(url)
        .post(`${API}/auth/logout`)
        .set({ Origin: ORIGIN, Cookie: `__Host-tf_session=${value}` });
      expect(out.status).toBe(204);
      expect(setCookieHeader(out)).toMatch(/^__Host-tf_session=;.*Expires=Thu, 01 Jan 1970/);
      expect((await me(`__Host-tf_session=${value}`)).status).toBe(401);
    } finally {
      closeAllSockets();
      await app.close();
    }
  });

  it('a handler that resolves the session again gets the prefixed cookie', async () => {
    // The invitation is made on the plain app (same database and mailbox).
    const owner = await signIn(t, a.owner.email);
    const user = await createUser(t, 'existing-cookie@example.test');
    const invited = await owner
      .post(`${API}/venues/${a.venueId}/invitations`)
      .set(browser)
      .send({ email: user.email, role: 'WAITER' });
    expect(invited.status).toBe(201);
    await t.drain();
    const token = tokenFromLastEmail(t, user.email);

    const app = await httpsApp();
    try {
      const url = await app.getUrl();
      const signedIn = await login(supertest.agent(url), user.email);
      expect(signedIn.status).toBe(200);
      const cookie = setCookieHeader(signedIn).split(';')[0] ?? '';
      expect(cookie).toMatch(/^__Host-tf_session=/);
      const accepted = await supertest(url)
        .post(`${API}/auth/invitations/accept-existing`)
        .set({ Origin: ORIGIN, Cookie: cookie })
        .send({ token });
      expect(accepted.status).toBe(200);
      expect(accepted.body.memberships).toMatchObject([{ venueId: a.venueId, role: 'WAITER' }]);
    } finally {
      await app.close();
    }
  });

  it('with a cookie domain configured the prefix cannot be used, and is not', async () => {
    const app = await httpsApp('tableflow.example');
    try {
      const signedIn = await login(supertest.agent(await app.getUrl()), a.manager.email);
      expect(signedIn.status).toBe(200);
      const header = setCookieHeader(signedIn);
      expect(header).toMatch(/^tf_session=[A-Za-z0-9_-]{43};/);
      expect(header).toContain('Domain=tableflow.example');
    } finally {
      await app.close();
    }
  });
});

describe('the kitchen device cookie where the browser can protect it (A-205 phase 2e)', () => {
  it('is __Host-tf_device over HTTPS: Secure, HttpOnly, SameSite=Lax, Path=/; only that name is read', async () => {
    await t.db.owner.query(
      `INSERT INTO venue_features (venue_id, feature) VALUES ($1, 'kitchen_flow') ON CONFLICT DO NOTHING`,
      [a.venueId],
    );
    const app = await httpsApp();
    try {
      const url = await app.getUrl();
      const owner = supertest.agent(url);
      const signedIn = await login(owner, a.owner.email);
      const session = /^(__Host-tf_session=[^;]+)/.exec(setCookieHeader(signedIn))?.[1] ?? '';
      const created = await supertest(url)
        .post(`${API}/venues/${a.venueId}/devices/pairings`)
        .set({ Origin: ORIGIN, Cookie: session })
        .send({ name: 'Kuhinja' });
      expect(created.status).toBe(201);
      expect(created.body.url as string).toMatch(new RegExp(`^${ORIGIN}/pair#token=`));
      const token = (created.body.url as string).split('#token=')[1];
      const paired = await supertest(url)
        .post(`${API}/devices/pair`)
        .set({ Origin: ORIGIN })
        .send({ token });
      expect(paired.status).toBe(204);
      const header = setCookieHeader(paired);
      expect(header).toMatch(/^__Host-tf_device=[A-Za-z0-9_-]{43};/);
      expect(header).toContain('Secure');
      expect(header).toContain('HttpOnly');
      expect(header).toContain('SameSite=Lax');
      expect(header).toContain('Path=/');
      expect(header).not.toContain('Domain=');
      const value = /^__Host-tf_device=([^;]+)/.exec(header)?.[1] ?? '';
      const me = (cookie: string) => supertest(url).get(`${API}/devices/me`).set('Cookie', cookie);
      expect((await me(`__Host-tf_device=${value}`)).status).toBe(200);
      expect((await me(`tf_device=${value}`)).status).toBe(401);
      // Never a staff session: the device's cookie opens no staff route.
      const staff = await supertest(url)
        .get(`${API}/auth/me`)
        .set('Cookie', `__Host-tf_device=${value}`);
      expect(staff.status).toBe(401);
    } finally {
      await app.close();
    }
  });
});
