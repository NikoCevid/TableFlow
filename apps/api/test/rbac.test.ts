import { createHash, randomBytes } from 'node:crypto';
import {
  DEVICE_PERMISSIONS,
  PERMISSIONS,
  PLATFORM_SETUP_PERMISSIONS,
  hasPermission,
  platformMayUse,
  uuidv7,
} from '@tableflow/shared';
import { ROLES, type Role } from '@tableflow/types';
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
} from './support/harness.ts';

/**
 * AUTO-GENERATED authorisation tests. They are derived from the routes the
 * application actually registers and from the permission matrix, so a new
 * route is covered the moment it exists, and a route without a policy, or one
 * that leaks across tenants, fails CI.
 */

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let routes: RouteInfo[];
const agents = {} as Record<Role, supertest.Agent>;
let outsider: supertest.Agent; // owner of ANOTHER venue
let platformAdmin: supertest.Agent;
let noMemberships: supertest.Agent;

const RANDOM_ID = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';
const STATE_CHANGING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Fills path parameters: :venueId with the given venue, every other id with a random UUID. */
const urlOf = (route: RouteInfo, venueId: string) =>
  `${API}${route.path.replace(':venueId', venueId).replace(/:[A-Za-z]+/g, RANDOM_ID)}`;

function send(
  agent: supertest.Agent,
  route: RouteInfo,
  venueId: string,
  headers: Record<string, string> = browser,
) {
  const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
  const request = agent[method](urlOf(route, venueId)).set(headers);
  // An empty JSON body: guards run before validation, so a permitted caller gets 422, not 401/403/404.
  return STATE_CHANGING.has(route.method) ? request.send({}) : request;
}

const label = (route: RouteInfo) => `${route.method} ${route.path}`;

beforeAll(async () => {
  t = await createTestApp({ database: 'rbac' });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  routes = listRoutes(t.app);

  agents.OWNER = await signIn(t, a.owner.email);
  agents.MANAGER = await signIn(t, a.manager.email);
  agents.WAITER = await signIn(t, a.waiter.email);
  agents.KITCHEN = await signIn(t, a.kitchen.email);
  outsider = await signIn(t, b.owner.email);
  platformAdmin = await signIn(
    t,
    (await createUser(t, 'admin@example.test', 'Admin', { platformAdmin: true })).email,
  );
  noMemberships = await signIn(t, (await createUser(t, 'nobody@example.test')).email);
});

afterAll(async () => {
  await t.close();
});

describe('policy coverage (deny by default)', () => {
  it('every route declares exactly one access policy', () => {
    expect(routes.length).toBeGreaterThan(20);
    expect(routes.filter((route) => route.policy === undefined).map(label)).toEqual([]);
  });

  /**
   * REVIEWED SPECIFICATION of who may call what. A new route, a changed policy
   * or a dropped rate limit shows up here as a diff to be reviewed.
   */
  it('the route table is exactly the reviewed one', () => {
    const describePolicy = (route: RouteInfo) => {
      const policy = route.policy;
      const base =
        policy === undefined
          ? 'NONE'
          : policy.kind === 'permission'
            ? `permission(${policy.permission})`
            : policy.kind;
      const extras = [
        route.allowPendingMfa ? 'pending-mfa-ok' : '',
        route.allowDevice ? 'device-ok' : '',
        route.rateLimits.length > 0
          ? // "!" marks a limit that FAILS CLOSED when the limiter is unavailable.
            `limits[${route.rateLimits.map((limit) => `${limit.rule}/${limit.by}${limit.onLimiterFailure === 'closed' ? '!' : ''}`).join(',')}]`
          : '',
      ].filter((part) => part !== '');
      return [base, ...extras].join(' ');
    };
    expect(Object.fromEntries(routes.map((route) => [label(route), describePolicy(route)])))
      .toMatchInlineSnapshot(`
        {
          "DELETE /platform/catalog/categories/:categoryId": "platform_admin limits[catalogWritePerUser/user]",
          "DELETE /platform/catalog/items/:itemId": "platform_admin limits[catalogWritePerUser/user]",
          "DELETE /platform/venues/:venueId/floor-plans/:planId": "platform_admin limits[floorPlanWritePerUser/user]",
          "DELETE /platform/venues/:venueId/floor-plans/tables/:tableId": "platform_admin limits[floorPlanWritePerUser/user]",
          "DELETE /venues/:venueId/categories/:categoryId": "permission(menu.write) limits[menuWritePerUser/user]",
          "DELETE /venues/:venueId/invitations/:invitationId": "permission(member.invite) limits[staffWritePerUser/user]",
          "DELETE /venues/:venueId/media/:mediaId": "permission(menu.write) limits[mediaWritePerUser/user]",
          "DELETE /venues/:venueId/members/:memberId": "permission(member.disable) limits[staffWritePerUser/user]",
          "DELETE /venues/:venueId/modifier-groups/:groupId": "permission(menu.write) limits[menuWritePerUser/user]",
          "DELETE /venues/:venueId/modifier-groups/:groupId/modifiers/:modifierId": "permission(menu.write) limits[menuWritePerUser/user]",
          "DELETE /venues/:venueId/products/:productId": "permission(menu.write) limits[menuWritePerUser/user]",
          "DELETE /venues/:venueId/tables/:tableId": "permission(table.write) limits[staffWritePerUser/user]",
          "DELETE /venues/:venueId/tables/:tableId/qr": "permission(qr.manage) limits[staffWritePerUser/user]",
          "GET /auth/me": "authenticated pending-mfa-ok",
          "GET /devices/me": "device",
          "GET /guest/media/:mediaId": "guest limits[guestMediaPerSession/guest!,guestMediaPerIp/ip!]",
          "GET /guest/menu": "guest limits[guestReadPerSession/guest!,guestReadPerIp/ip!]",
          "GET /guest/orders": "guest limits[guestReadPerSession/guest!,guestReadPerIp/ip!]",
          "GET /guest/orders/:orderId": "guest limits[guestReadPerSession/guest!,guestReadPerIp/ip!]",
          "GET /guest/session": "guest limits[guestReadPerSession/guest!,guestReadPerIp/ip!]",
          "GET /health": "public",
          "GET /platform/catalog": "platform_admin",
          "GET /platform/catalog/images/:imageId/content": "platform_admin",
          "GET /platform/venues": "platform_admin",
          "GET /platform/venues/:venueId/floor-plans": "platform_admin",
          "GET /platform/venues/:venueId/floor-plans/:planId": "platform_admin",
          "GET /platform/venues/:venueId/floor-plans/tables": "platform_admin",
          "GET /platform/venues/:venueId/floor-plans/tables/:tableId/qr/image": "platform_admin",
          "GET /platform/venues/:venueId/menu/catalog": "platform_admin",
          "GET /ready": "public",
          "GET /venues": "authenticated",
          "GET /venues/:venueId": "permission(venue.read)",
          "GET /venues/:venueId/analytics": "permission(analytics.read) limits[reportReadPerUser/user]",
          "GET /venues/:venueId/audit": "permission(audit.read) limits[reportReadPerUser/user]",
          "GET /venues/:venueId/categories": "permission(menu.read)",
          "GET /venues/:venueId/categories/:categoryId": "permission(menu.read)",
          "GET /venues/:venueId/devices": "permission(device.manage)",
          "GET /venues/:venueId/events": "permission(order.read) device-ok",
          "GET /venues/:venueId/floor-plans": "permission(table.read)",
          "GET /venues/:venueId/invitations": "permission(member.invite)",
          "GET /venues/:venueId/kitchen/orders": "permission(order.read) device-ok",
          "GET /venues/:venueId/kitchen/orders/:orderId": "permission(order.read) device-ok",
          "GET /venues/:venueId/media": "permission(menu.read)",
          "GET /venues/:venueId/media/:mediaId": "permission(menu.read)",
          "GET /venues/:venueId/media/:mediaId/content": "permission(menu.read)",
          "GET /venues/:venueId/members": "permission(member.read)",
          "GET /venues/:venueId/menu": "permission(menu.read)",
          "GET /venues/:venueId/modifier-groups": "permission(menu.read)",
          "GET /venues/:venueId/modifier-groups/:groupId": "permission(menu.read)",
          "GET /venues/:venueId/modifier-groups/:groupId/modifiers/:modifierId": "permission(menu.read)",
          "GET /venues/:venueId/orders": "permission(order.read)",
          "GET /venues/:venueId/orders/:orderId": "permission(order.read)",
          "GET /venues/:venueId/products": "permission(menu.read)",
          "GET /venues/:venueId/products/:productId": "permission(menu.read)",
          "GET /venues/:venueId/setup": "permission(venue.update)",
          "GET /venues/:venueId/tables": "permission(table.read)",
          "GET /venues/:venueId/tables/:tableId": "permission(table.read)",
          "GET /venues/:venueId/tables/:tableId/qr": "permission(qr.manage)",
          "GET /venues/:venueId/tables/:tableId/qr/image": "permission(qr.manage)",
          "PATCH /platform/catalog/categories/:categoryId": "platform_admin limits[catalogWritePerUser/user]",
          "PATCH /platform/catalog/items/:itemId": "platform_admin limits[catalogWritePerUser/user]",
          "PATCH /platform/venues/:venueId/floor-plans/:planId": "platform_admin limits[floorPlanWritePerUser/user]",
          "PATCH /platform/venues/:venueId/floor-plans/tables/:tableId": "platform_admin limits[floorPlanWritePerUser/user]",
          "PATCH /venues/:venueId": "permission(venue.update) limits[staffWritePerUser/user]",
          "PATCH /venues/:venueId/categories/:categoryId": "permission(menu.write) limits[menuWritePerUser/user]",
          "PATCH /venues/:venueId/members/:memberId": "permission(member.disable) limits[staffWritePerUser/user]",
          "PATCH /venues/:venueId/modifier-groups/:groupId": "permission(menu.write) limits[menuWritePerUser/user]",
          "PATCH /venues/:venueId/modifier-groups/:groupId/modifiers/:modifierId": "permission(menu.write) limits[menuWritePerUser/user]",
          "PATCH /venues/:venueId/products/:productId": "permission(menu.write) limits[menuWritePerUser/user]",
          "PATCH /venues/:venueId/products/:productId/availability": "permission(menu.availability) limits[menuWritePerUser/user]",
          "PATCH /venues/:venueId/tables/:tableId": "permission(table.write) limits[staffWritePerUser/user]",
          "POST /auth/invitations/accept": "public limits[acceptInvitationPerIp/ip]",
          "POST /auth/invitations/accept-existing": "authenticated limits[acceptInvitationPerIp/ip]",
          "POST /auth/invitations/preview": "public limits[acceptInvitationPerIp/ip]",
          "POST /auth/login": "public limits[loginPerIp/ip,loginPerEmail/email]",
          "POST /auth/logout": "authenticated pending-mfa-ok",
          "POST /auth/mfa/disable": "authenticated limits[mfaVerifyPerSession/session,mfaVerifyPerUser/user]",
          "POST /auth/mfa/enroll/confirm": "authenticated pending-mfa-ok limits[mfaVerifyPerSession/session,mfaVerifyPerUser/user]",
          "POST /auth/mfa/enroll/start": "authenticated pending-mfa-ok",
          "POST /auth/mfa/verify": "authenticated pending-mfa-ok limits[mfaVerifyPerSession/session,mfaVerifyPerUser/user]",
          "POST /auth/password/change": "authenticated limits[changePasswordPerUser/user]",
          "POST /auth/password/forgot": "public limits[forgotPasswordPerIp/ip,forgotPasswordPerEmail/email]",
          "POST /auth/password/reset": "public limits[resetPasswordPerIp/ip]",
          "POST /devices/pair": "public limits[devicePairPerIp/ip!]",
          "POST /guest/orders": "guest limits[guestOrderCreatePerSession/guest!,guestOrderCreatePerIp/ip!]",
          "POST /guest/sessions": "public limits[guestSessionCreatePerCodeAndIp/qrTokenAndIp!,guestSessionCreatePerIp/ip!,guestSessionCreatePerCode/qrToken!]",
          "POST /platform/catalog/categories": "platform_admin limits[catalogWritePerUser/user]",
          "POST /platform/catalog/images": "platform_admin limits[catalogWritePerUser/user]",
          "POST /platform/catalog/images/:imageId/complete": "platform_admin limits[catalogWritePerUser/user]",
          "POST /platform/catalog/items": "platform_admin limits[catalogWritePerUser/user]",
          "POST /platform/venues": "platform_admin limits[platformWritePerUser/user]",
          "POST /platform/venues/:venueId/floor-plans": "platform_admin limits[floorPlanWritePerUser/user]",
          "POST /platform/venues/:venueId/floor-plans/:planId/discard-draft": "platform_admin limits[floorPlanWritePerUser/user]",
          "POST /platform/venues/:venueId/floor-plans/:planId/publish": "platform_admin limits[floorPlanWritePerUser/user]",
          "POST /platform/venues/:venueId/floor-plans/:planId/unlock": "platform_admin limits[floorPlanWritePerUser/user]",
          "POST /platform/venues/:venueId/floor-plans/tables": "platform_admin limits[qrGeneratePerUser/user]",
          "POST /platform/venues/:venueId/members/:memberId/login-link": "platform_admin limits[loginLinkPerUser/user]",
          "POST /platform/venues/:venueId/menu/catalog-import": "platform_admin limits[catalogWritePerUser/user]",
          "POST /platform/venues/:venueId/menu/copy": "platform_admin limits[platformWritePerUser/user]",
          "POST /venues/:venueId/categories": "permission(menu.write) limits[menuWritePerUser/user]",
          "POST /venues/:venueId/devices/:deviceId/revoke": "permission(device.manage) limits[staffWritePerUser/user]",
          "POST /venues/:venueId/devices/pairings": "permission(device.pair) limits[devicePairingCreatePerUser/user]",
          "POST /venues/:venueId/invitations": "permission(member.invite) limits[invitePerUser/user]",
          "POST /venues/:venueId/kitchen/orders/:orderId/transitions": "permission(order.transition) device-ok limits[orderWritePerUser/user,deviceWritePerDevice/device]",
          "POST /venues/:venueId/media": "permission(menu.write) limits[mediaWritePerUser/user]",
          "POST /venues/:venueId/media/:mediaId/complete": "permission(menu.write) limits[mediaWritePerUser/user]",
          "POST /venues/:venueId/modifier-groups": "permission(menu.write) limits[menuWritePerUser/user]",
          "POST /venues/:venueId/modifier-groups/:groupId/modifiers": "permission(menu.write) limits[menuWritePerUser/user]",
          "POST /venues/:venueId/orders/:orderId/acknowledge": "permission(order.transition) limits[orderWritePerUser/user]",
          "POST /venues/:venueId/orders/:orderId/notes/redact": "permission(order.notes.redact) limits[orderWritePerUser/user]",
          "POST /venues/:venueId/orders/:orderId/transitions": "permission(order.transition) limits[orderWritePerUser/user]",
          "POST /venues/:venueId/products": "permission(menu.write) limits[menuWritePerUser/user]",
          "POST /venues/:venueId/tables": "permission(table.write) limits[qrGeneratePerUser/user]",
          "POST /venues/:venueId/tables/:tableId/qr/rotate": "permission(qr.manage) limits[qrGeneratePerUser/user]",
          "PUT /platform/catalog/images/:imageId/content": "platform_admin limits[catalogWritePerUser/user]",
          "PUT /platform/venues/:venueId/floor-plans/:planId/draft": "platform_admin limits[floorPlanWritePerUser/user]",
          "PUT /venues/:venueId/features/:feature": "permission(venue.features) limits[staffWritePerUser/user]",
          "PUT /venues/:venueId/media/:mediaId/content": "permission(menu.write) limits[mediaWritePerUser/user]",
          "PUT /venues/:venueId/type": "permission(venue.features) limits[staffWritePerUser/user]",
        }
      `);
  });

  it('every permission a route asks for exists in the matrix', () => {
    for (const route of routes) {
      if (route.policy?.kind === 'permission')
        expect(PERMISSIONS, label(route)).toContain(route.policy.permission);
    }
  });

  it('every route under a venue is protected by a permission (never merely "authenticated")', () => {
    const venueRoutes = routes.filter(
      (route) => route.path.includes(':venueId') && !route.path.startsWith('/platform/'),
    );
    expect(venueRoutes.length).toBeGreaterThanOrEqual(8);
    expect(venueRoutes.filter((route) => route.policy?.kind !== 'permission').map(label)).toEqual(
      [],
    );
  });

  it('a platform route names a venue only for its floor plans, login links, the menu copy and the catalogue import (A-183, A-189, A-190, A-194)', () => {
    const exception = routes.filter(
      (route) => route.path.startsWith('/platform/') && route.path.includes(':venueId'),
    );
    expect(exception.length).toBeGreaterThan(0);
    expect(
      exception
        .filter(
          (route) =>
            !route.path.startsWith('/platform/venues/:venueId/floor-plans') &&
            // A-189: a new login link for a member, platform only.
            route.path !== '/platform/venues/:venueId/members/:memberId/login-link' &&
            // A-190: copying another venue's menu, the one route that touches two venues.
            route.path !== '/platform/venues/:venueId/menu/copy' &&
            // A-194: the catalogue as one venue sees it, and adding from it.
            route.path !== '/platform/venues/:venueId/menu/catalog' &&
            route.path !== '/platform/venues/:venueId/menu/catalog-import',
        )
        .map(label),
    ).toEqual([]);
  });

  it('every route that changes something is rate limited (phase 10 review)', () => {
    // Exceptions, reviewed: ending one's own session, and starting the MFA
    // enrolment (it only draws a secret for the current session).
    const exempt = new Set(['POST /auth/logout', 'POST /auth/mfa/enroll/start']);
    const unlimited = routes.filter(
      (route) =>
        route.method !== 'GET' && route.rateLimits.length === 0 && !exempt.has(label(route)),
    );
    expect(unlimited.map(label)).toEqual([]);
  });

  it('reads that aggregate many rows are rate limited', () => {
    for (const path of ['/venues/:venueId/analytics', '/venues/:venueId/audit']) {
      const route = routes.find((candidate) => candidate.path === path);
      expect(
        route?.rateLimits.map((limit) => limit.rule),
        path,
      ).toEqual(['reportReadPerUser']);
    }
  });

  it('every platform route is restricted to platform administrators', () => {
    const platformRoutes = routes.filter((route) => route.path.startsWith('/platform'));
    expect(platformRoutes.length).toBeGreaterThanOrEqual(2);
    expect(
      platformRoutes.filter((route) => route.policy?.kind !== 'platform_admin').map(label),
    ).toEqual([]);
  });

  it('every public state-changing route is rate limited', () => {
    const exposed = routes.filter(
      (route) => route.policy?.kind === 'public' && STATE_CHANGING.has(route.method),
    );
    expect(exposed.length).toBeGreaterThanOrEqual(4);
    expect(
      exposed.filter((route) => !route.rateLimits.some((limit) => limit.by === 'ip')).map(label),
    ).toEqual([]);
  });

  it('every guest route is anonymous-facing: no venue in the path, limited per IP, failing closed', () => {
    const guestRoutes = routes.filter((route) => route.path.startsWith('/guest'));
    expect(guestRoutes.length).toBeGreaterThanOrEqual(2);
    for (const route of guestRoutes) {
      expect(['guest', 'public'], label(route)).toContain(route.policy?.kind);
      expect(route.path, label(route)).not.toMatch(/:venueId|:tableId|:sessionId/);
      expect(
        route.rateLimits.some((limit) => limit.by === 'ip'),
        label(route),
      ).toBe(true);
      expect(
        route.rateLimits.filter((limit) => limit.onLimiterFailure !== 'closed'),
        label(route),
      ).toEqual([]);
    }
    // ...and nothing outside /guest uses the guest policy.
    expect(
      routes
        .filter((route) => route.policy?.kind === 'guest' && !route.path.startsWith('/guest'))
        .map(label),
    ).toEqual([]);
  });

  it('only the MFA endpoints, me and logout are reachable with a pending second factor', () => {
    expect(
      routes
        .filter((route) => route.allowPendingMfa)
        .map(label)
        .sort(),
    ).toEqual([
      'GET /auth/me',
      'POST /auth/logout',
      'POST /auth/mfa/enroll/confirm',
      'POST /auth/mfa/enroll/start',
      'POST /auth/mfa/verify',
    ]);
  });
});

describe('every non-public route requires a session', () => {
  it('answers 401 without a cookie', async () => {
    const protectedRoutes = routes.filter((route) => route.policy?.kind !== 'public');
    expect(protectedRoutes.length).toBeGreaterThan(15);
    for (const route of protectedRoutes) {
      const response = await send(t.request(), route, a.venueId);
      expect(response.status, label(route)).toBe(401);
      expect(response.body.error.code, label(route)).toBe('UNAUTHENTICATED');
    }
  });
});

describe('staff and guests are separate worlds', () => {
  /** A guest cookie for table 1 of venue A, minted the way a scan does. */
  async function guestAgent(): Promise<supertest.Agent> {
    const created = await agents.OWNER.post(`${API}/venues/${a.venueId}/tables`)
      .set(browser)
      .send({ number: `G${String(Date.now() % 100_000)}` });
    expect(created.status).toBe(201);
    const token = (created.body.qrCode.url as string).split('/t/')[1];
    const agent = t.request();
    const scanned = await agent.post(`${API}/guest/sessions`).set(browser).send({ token });
    expect(scanned.status).toBe(201);
    return agent;
  }

  it('a guest session opens no staff route: 401 everywhere', async () => {
    const guest = await guestAgent();
    expect((await guest.get(`${API}/guest/session`)).status).toBe(200);
    const staffRoutes = routes.filter(
      (route) => route.policy?.kind !== 'public' && route.policy?.kind !== 'guest',
    );
    expect(staffRoutes.length).toBeGreaterThan(20);
    for (const route of staffRoutes) {
      const response = await send(guest, route, a.venueId);
      expect(response.status, label(route)).toBe(401);
      expect(response.body.error.code, label(route)).toBe('UNAUTHENTICATED');
    }
  });

  it('a staff session opens no guest route, whatever the role', async () => {
    const guestRoutes = routes.filter((route) => route.policy?.kind === 'guest');
    expect(guestRoutes.length).toBeGreaterThanOrEqual(1);
    for (const agent of [agents.OWNER, agents.WAITER, platformAdmin]) {
      for (const route of guestRoutes) {
        const response = await send(agent, route, a.venueId);
        expect(response.status, label(route)).toBe(401);
        expect(response.body.error.code, label(route)).toBe('UNAUTHENTICATED');
      }
    }
  });
});

describe('tenant isolation on every venue route', () => {
  const venueRoutes = () => routes.filter((route) => route.policy?.kind === 'permission');

  it('a member (even the OWNER) of another venue gets 404', async () => {
    for (const route of venueRoutes()) {
      const response = await send(outsider, route, a.venueId);
      expect(response.status, label(route)).toBe(404);
      expect(response.body.error.code, label(route)).toBe('NOT_FOUND');
    }
  });

  it('a platform administrator gets the 404 of an outsider wherever the venue is not being set up (A-188)', async () => {
    const closed = venueRoutes().filter(
      (route) => route.policy?.kind === 'permission' && !platformMayUse(route.policy.permission),
    );
    // Orders, their transitions, events, analytics and the audit log, at least.
    expect(closed.length).toBeGreaterThanOrEqual(7);
    for (const route of closed) {
      const response = await send(platformAdmin, route, a.venueId);
      expect(response.status, label(route)).toBe(404);
      expect(response.body.error.code, label(route)).toBe('NOT_FOUND');
    }
  });

  it('setting a venue up, a platform administrator gets exactly what its owner gets (A-188)', async () => {
    const open = venueRoutes().filter(
      (route) =>
        route.policy?.kind === 'permission' &&
        platformMayUse(route.policy.permission) &&
        hasPermission('OWNER', route.policy.permission),
    );
    expect(open.length).toBeGreaterThan(30);
    for (const route of open) {
      const owner = await send(agents.OWNER, route, a.venueId);
      const platform = await send(platformAdmin, route, a.venueId);
      expect(platform.status, label(route)).toBe(owner.status);
    }
  });

  it("the platform's own routes (A-205): the platform passes, every role of the venue gets 403", async () => {
    const own = venueRoutes().filter(
      (route) =>
        route.policy?.kind === 'permission' &&
        platformMayUse(route.policy.permission) &&
        !ROLES.some(
          (role) =>
            route.policy?.kind === 'permission' && hasPermission(role, route.policy.permission),
        ),
    );
    expect(own.map(label).sort()).toEqual([
      'PUT /venues/:venueId/features/:feature',
      'PUT /venues/:venueId/type',
    ]);
    for (const route of own) {
      for (const role of ROLES) {
        expect((await send(agents[role], route, a.venueId)).status, `${role} ${label(route)}`).toBe(
          403,
        );
      }
      // Past the guard: an empty body or an unknown feature, never an auth refusal.
      expect([401, 403, 404]).not.toContain(
        (
          await send(
            platformAdmin,
            { ...route, path: route.path.replace(':feature', 'allergens') },
            a.venueId,
          )
        ).status,
      );
    }
  });

  it('the setup permissions are the reviewed ones: nothing about orders, guests or reports', () => {
    expect(PLATFORM_SETUP_PERMISSIONS).toEqual([
      'venue.read',
      'venue.update',
      'venue.update_legal',
      'venue.features',
      'member.read',
      'member.invite',
      'member.disable',
      'member.change_role',
      'table.read',
      'table.write',
      'qr.manage',
      'menu.read',
      'menu.write',
      'menu.availability',
      // A-205 phase 2e: list and revoke kitchen devices; pairing (device.pair) is never the platform's.
      'device.manage',
    ]);
    expect(PLATFORM_SETUP_PERMISSIONS).not.toContain('device.pair');
    for (const permission of PLATFORM_SETUP_PERMISSIONS) {
      expect(permission).not.toMatch(/^(order|audit|analytics)./);
    }
  });

  it('a signed-in user without any membership gets 404', async () => {
    for (const route of venueRoutes()) {
      expect((await send(noMemberships, route, a.venueId)).status, label(route)).toBe(404);
    }
  });

  it('an unknown or malformed venue id gets 404, the same as a foreign one', async () => {
    for (const route of venueRoutes()) {
      for (const venueId of [RANDOM_ID, 'not-a-uuid', '1%20OR%201=1']) {
        const response = await send(agents.OWNER, route, venueId);
        expect(response.status, `${label(route)} with ${venueId}`).toBe(404);
      }
    }
  });

  it('a disabled member and a removed member get 404', async () => {
    const disabled = await createUser(t, 'disabled-member@example.test');
    const removed = await createUser(t, 'removed-member@example.test');
    await t.db.owner.query(
      `INSERT INTO venue_members (id, venue_id, user_id, role, status, deleted_at) VALUES
         (gen_random_uuid(), $1, $2, 'OWNER', 'DISABLED', NULL),
         (gen_random_uuid(), $1, $3, 'OWNER', 'ACTIVE', now())`,
      [a.venueId, disabled.id, removed.id],
    );
    for (const user of [disabled, removed]) {
      const agent = await signIn(t, user.email);
      for (const route of venueRoutes()) {
        expect((await send(agent, route, a.venueId)).status, `${user.email} ${label(route)}`).toBe(
          404,
        );
      }
    }
  });

  it('nothing in the other venue changed', async () => {
    const members = await t.db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM venue_members WHERE venue_id = $1 AND status = 'ACTIVE' AND deleted_at IS NULL`,
      [b.venueId],
    );
    expect(members.rows[0]?.n).toBe('4');
    expect(
      (await t.db.owner.query(`SELECT 1 FROM venue_invitations WHERE venue_id = $1`, [b.venueId]))
        .rowCount,
    ).toBe(0);
  });
});

describe('the permission matrix is enforced on every venue route', () => {
  it.each(ROLES)('%s: 403 exactly where the matrix denies the permission', async (role) => {
    for (const route of routes) {
      if (route.policy?.kind !== 'permission') continue;
      const response = await send(agents[role], route, a.venueId);
      if (hasPermission(role, route.policy.permission)) {
        // Authorised: whatever happens next (validation 422, unknown child id 404, success), it is not an auth refusal.
        expect([401, 403], `${role} ${label(route)}`).not.toContain(response.status);
      } else {
        expect(response.status, `${role} ${label(route)}`).toBe(403);
        expect(response.body.error.code).toBe('FORBIDDEN');
      }
    }
  });

  it('the generated cases really include both outcomes for the lower roles', () => {
    const permissionRoutes = routes.filter((route) => route.policy?.kind === 'permission');
    for (const role of ['WAITER', 'KITCHEN'] as const) {
      const allowed = permissionRoutes.filter(
        (route) =>
          route.policy?.kind === 'permission' && hasPermission(role, route.policy.permission),
      );
      expect(allowed.length).toBeGreaterThan(0);
      expect(allowed.length).toBeLessThan(permissionRoutes.length);
    }
  });
});

describe('platform routes', () => {
  it('non-administrators get 403, whatever their venue role', async () => {
    const platformRoutes = routes.filter((route) => route.policy?.kind === 'platform_admin');
    for (const route of platformRoutes) {
      for (const agent of [
        agents.OWNER,
        agents.MANAGER,
        agents.WAITER,
        agents.KITCHEN,
        noMemberships,
      ]) {
        const response = await send(agent, route, a.venueId);
        expect(response.status, label(route)).toBe(403);
      }
      expect([401, 403]).not.toContain((await send(platformAdmin, route, a.venueId)).status);
    }
  });
});

describe('CSRF: every state-changing route checks the origin before anything else', () => {
  const stateChanging = () => routes.filter((route) => STATE_CHANGING.has(route.method));

  it.each([
    ['a foreign Origin', { Origin: 'https://evil.example' }],
    ['a look-alike Origin', { Origin: 'http://localhost:3000.evil.example' }],
    ['the right host on another port', { Origin: 'http://localhost:3001' }],
    ['the right host on another scheme', { Origin: 'https://localhost:3000' }],
    ['Origin: null (sandboxed frame, data: URL)', { Origin: 'null' }],
    ['no Origin but Sec-Fetch-Site: cross-site', { 'Sec-Fetch-Site': 'cross-site' }],
  ])(
    '%s is refused with ORIGIN_REJECTED on every route, signed in or not',
    async (_name, headers) => {
      expect(stateChanging().length).toBeGreaterThanOrEqual(12);
      for (const route of stateChanging()) {
        for (const agent of [agents.OWNER, t.request()]) {
          const response = await send(agent, route, a.venueId, headers);
          expect(response.status, label(route)).toBe(403);
          expect(response.body.error.code, label(route)).toBe('ORIGIN_REJECTED');
        }
      }
    },
  );

  it.each([
    ['the web origin', { Origin: 'http://localhost:3000' }],
    ['no Origin, same-origin fetch metadata', { 'Sec-Fetch-Site': 'same-origin' }],
    ['no browser headers at all (a non-browser client)', {}],
  ])('%s passes the origin check', async (_name, headers) => {
    // A throwaway session: this loop really calls logout.
    const agent = await signIn(t, a.owner.email);
    for (const route of stateChanging()) {
      const response = await send(agent, route, a.venueId, headers);
      expect(response.body?.error?.code, label(route)).not.toBe('ORIGIN_REJECTED');
    }
  });

  it('read-only routes are not subject to the origin check', async () => {
    const agent = await signIn(t, a.owner.email);
    const response = await agent.get(`${API}/auth/me`).set({ Origin: 'https://evil.example' });
    expect(response.status).toBe(200);
    // ...but the browser would not let that page read the answer:
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('a paired kitchen device (A-205 phase 2e)', () => {
  /** A device of venue A, paired the way a tablet does: its cookie in the agent. */
  async function deviceAgent(): Promise<supertest.Agent> {
    const deviceId = uuidv7();
    const token = randomBytes(32).toString('base64url');
    await t.db.owner.query(
      `INSERT INTO venue_devices (id, venue_id, name, created_by_user_id) VALUES ($1, $2, 'Kuhinja', $3)`,
      [deviceId, a.venueId, a.ownerUserId],
    );
    await t.db.owner.query(
      `INSERT INTO device_pairings (id, venue_id, device_id, token_hash, expires_at, created_by_user_id)
       VALUES ($1, $2, $3, $4, now() + interval '5 minutes', $5)`,
      [
        uuidv7(),
        a.venueId,
        deviceId,
        createHash('sha256').update(token).digest('hex'),
        a.ownerUserId,
      ],
    );
    const agent = t.request();
    const paired = await agent.post(`${API}/devices/pair`).set(browser).send({ token });
    expect(paired.status).toBe(204);
    expect((await agent.get(`${API}/devices/me`)).status).toBe(200);
    return agent;
  }

  it('the routes a device may use are exactly the reviewed ones, each within DEVICE_PERMISSIONS', () => {
    const open = routes.filter((route) => route.allowDevice);
    expect(open.map(label)).toEqual([
      'GET /venues/:venueId/events',
      'GET /venues/:venueId/kitchen/orders',
      'GET /venues/:venueId/kitchen/orders/:orderId',
      'POST /venues/:venueId/kitchen/orders/:orderId/transitions',
    ]);
    for (const route of open) {
      expect(route.policy?.kind, label(route)).toBe('permission');
      if (route.policy?.kind === 'permission') {
        expect(DEVICE_PERMISSIONS, label(route)).toContain(route.policy.permission);
      }
    }
  });

  it('every other route answers a device 401, as no session: administration, board, platform, audit, analytics, orders', async () => {
    const device = await deviceAgent();
    const closed = routes.filter(
      (route) =>
        !route.allowDevice && route.policy?.kind !== 'public' && route.policy?.kind !== 'device',
    );
    expect(closed.length).toBeGreaterThan(100);
    for (const route of closed) {
      const response = await send(device, route, a.venueId);
      expect(response.status, label(route)).toBe(401);
      expect(response.body.error.code, label(route)).toBe('UNAUTHENTICATED');
    }
  });

  it("its own venue's kitchen routes let it in; another venue's are 404", async () => {
    const device = await deviceAgent();
    for (const route of routes.filter((candidate) => candidate.allowDevice)) {
      const own = await send(device, route, a.venueId);
      expect([401, 403], label(route)).not.toContain(own.status);
      const other = await send(device, route, b.venueId);
      expect(other.status, label(route)).toBe(404);
      expect(other.body.error.code, label(route)).toBe('NOT_FOUND');
    }
  });

  it("a staff session or a guest session never opens the device's own routes", async () => {
    const own = routes.filter((route) => route.policy?.kind === 'device');
    expect(own.map(label)).toEqual(['GET /devices/me']);
    for (const agent of [agents.OWNER, agents.KITCHEN, platformAdmin]) {
      for (const route of own) {
        expect((await send(agent, route, a.venueId)).status, label(route)).toBe(401);
      }
    }
  });

  it("pairing is the venue OWNER's and MANAGER's only; the platform lists and revokes, never pairs", async () => {
    const pair = routes.find((route) => label(route) === 'POST /venues/:venueId/devices/pairings');
    expect(pair?.policy).toEqual({ kind: 'permission', permission: 'device.pair' });
    if (pair === undefined) return;
    expect((await send(platformAdmin, pair, a.venueId)).status).toBe(404);
    expect((await send(agents.WAITER, pair, a.venueId)).status).toBe(403);
    expect((await send(agents.KITCHEN, pair, a.venueId)).status).toBe(403);
    // Past the guards (an empty body is 422) for the owner and the manager.
    expect((await send(agents.OWNER, pair, a.venueId)).status).toBe(422);
    expect((await send(agents.MANAGER, pair, a.venueId)).status).toBe(422);
    const list = routes.find((route) => label(route) === 'GET /venues/:venueId/devices');
    if (list === undefined) throw new Error('no device list route');
    expect((await send(platformAdmin, list, a.venueId)).status).toBe(200);
  });
});
