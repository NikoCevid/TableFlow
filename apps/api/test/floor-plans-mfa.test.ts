import { EMPTY_FLOOR_PLAN_DOCUMENT } from '@tableflow/validation';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RouteInfo, listRoutes } from '../src/common/security/route-catalog.ts';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTestApp,
  createUser,
  createVenue,
  signIn,
  totpCode,
} from './support/harness.ts';

/**
 * The exception of A-183 stands behind the second factor like everything else a
 * platform administrator can reach. Here MFA is enforced, as in production.
 */

let t: TestApp;
let venue: VenueWithUsers;
let floorPlanRoutes: RouteInfo[];

const RANDOM_ID = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';

beforeAll(async () => {
  t = await createTestApp({ database: 'floor_plans_mfa', mfaEnforcement: true });
  venue = await createVenue(t, 'A');
  floorPlanRoutes = listRoutes(t.app).filter((route) =>
    route.path.startsWith('/platform/venues/:venueId/floor-plans'),
  );
});

afterAll(async () => {
  await t.close();
});

const base = () => `${API}/platform/venues/${venue.venueId}/floor-plans`;

const call = (agent: supertest.Agent, route: RouteInfo) => {
  const url = `${API}${route.path.replace(':venueId', venue.venueId).replace(/:[A-Za-z]+/g, RANDOM_ID)}`;
  const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
  const request = agent[method](url).set(browser);
  return route.method === 'GET' ? request : request.send({});
};

describe('floor plan routes with MFA enforced', () => {
  it('a platform administrator without a factor gets 403 MFA_REQUIRED on every route', async () => {
    const admin = await createUser(t, 'admin-enrol@example.test', 'Admin', { platformAdmin: true });
    const agent = await signIn(t, admin.email);
    expect(floorPlanRoutes.length).toBeGreaterThanOrEqual(14);
    for (const route of floorPlanRoutes) {
      const response = await call(agent, route);
      expect(response.status, `${route.method} ${route.path}`).toBe(403);
      expect(response.body.error, `${route.method} ${route.path}`).toMatchObject({
        code: 'MFA_REQUIRED',
        details: { mfa_state: 'ENROLLMENT_REQUIRED' },
      });
    }
  });

  it('works after the second factor; a new session has to verify first', async () => {
    const admin = await createUser(t, 'admin-verify@example.test', 'Admin', {
      platformAdmin: true,
    });
    const agent = await signIn(t, admin.email);
    const refused = await agent.post(base()).set(browser).send({ name: 'Unutra' });
    expect(refused.body.error.code).toBe('MFA_REQUIRED');

    // Enrolling is what passes the second factor in this session.
    const start = await agent.post(`${API}/auth/mfa/enroll/start`).set(browser);
    const secret = start.body.secret as string;
    const confirm = await agent
      .post(`${API}/auth/mfa/enroll/confirm`)
      .set(browser)
      .send({ code: totpCode(t, secret) });
    expect(confirm.status).toBe(200);

    const created = await agent.post(base()).set(browser).send({ name: 'Unutra' });
    expect(created.status).toBe(201);
    const planId = created.body.id as string;
    const saved = await agent
      .put(`${base()}/${planId}/draft`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ ...EMPTY_FLOOR_PLAN_DOCUMENT, elements: [] });
    expect(saved.status).toBe(200);

    // The next sign-in starts over: refused until it verifies.
    const next = await signIn(t, admin.email);
    for (const route of floorPlanRoutes) {
      const response = await call(next, route);
      expect(response.status, `${route.method} ${route.path}`).toBe(403);
      expect(response.body.error, `${route.method} ${route.path}`).toMatchObject({
        code: 'MFA_REQUIRED',
        details: { mfa_state: 'VERIFICATION_REQUIRED' },
      });
    }
    // Past the codes already used, so the next code is no replay.
    t.clock.advance(61_000);
    const verified = await next
      .post(`${API}/auth/mfa/verify`)
      .set(browser)
      .send({ code: totpCode(t, secret) });
    expect(verified.status).toBe(204);
    const list = await next.get(base());
    expect(list.status).toBe(200);
    expect((list.body as { id: string }[]).map((plan) => plan.id)).toEqual([planId]);
    expect((await next.get(`${base()}/${planId}`)).status).toBe(200);
  });
});
