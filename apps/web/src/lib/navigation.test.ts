import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ROUTES,
  homeFor,
  legalHome,
  routeForStep,
  safeNextPath,
  showsBoardLink,
  showsVenuesLink,
  singleVenueHome,
  stepFor,
  withNext,
} from './navigation.ts';

describe('safeNextPath', () => {
  it.each([
    ['/venues', '/venues'],
    ['/venues/abc/orders?x=1', '/venues/abc/orders?x=1'],
    ['/venues/../venues', '/venues'],
  ])('keeps a path of this site: %s', (input, expected) => {
    expect(safeNextPath(input)).toBe(expected);
  });

  it.each([
    'https://evil.example/',
    '//evil.example/x',
    '/\\evil.example',
    '\\\\evil.example',
    'javascript:alert(1)',
    '/venues\n//evil',
    '/venues\t',
    'venues',
    '',
    '/login',
    '/login/mfa',
    '/mfa/setup',
  ])('refuses %j', (input) => {
    expect(safeNextPath(input)).toBeNull();
  });

  it('property: whatever comes in, what goes out is a same-site path or null', () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        const result = safeNextPath(input);
        if (result === null) return;
        expect(result.startsWith('/')).toBe(true);
        expect(result.startsWith('//')).toBe(false);
        expect(new URL(result, 'https://site.test').origin).toBe('https://site.test');
      }),
      { numRuns: 2000 },
    );
  });
});

describe('where a user goes', () => {
  it('follows the MFA state of the session', () => {
    const me = (
      state: 'NOT_REQUIRED' | 'VERIFIED' | 'VERIFICATION_REQUIRED' | 'ENROLLMENT_REQUIRED',
    ) => ({
      mfa: { state, enrolled: false, required: false },
    });
    expect(stepFor(me('NOT_REQUIRED'))).toBe('ready');
    expect(stepFor(me('VERIFIED'))).toBe('ready');
    expect(stepFor(me('VERIFICATION_REQUIRED'))).toBe('mfa-verify');
    expect(stepFor(me('ENROLLMENT_REQUIRED'))).toBe('mfa-setup');
  });

  it('carries a safe destination through the second factor', () => {
    expect(routeForStep('ready', '/venues/x/orders')).toBe('/venues/x/orders');
    expect(routeForStep('ready', '//evil')).toBe(ROUTES.venues);
    expect(routeForStep('mfa-verify', '/venues/x/orders')).toBe(
      '/login/mfa?next=%2Fvenues%2Fx%2Forders',
    );
    expect(withNext(ROUTES.login, 'https://evil')).toBe(ROUTES.login);
  });
});

describe('the home of a signed-in user (A-212)', () => {
  const admin = { user: { isPlatformAdmin: true }, memberships: [] };
  const staff = { user: { isPlatformAdmin: false }, memberships: [] };

  it('is the platform list for a platform administrator, never the empty /venues', () => {
    expect(homeFor(admin)).toBe(ROUTES.platform);
    expect(routeForStep('ready', null, homeFor(admin))).toBe(ROUTES.platform);
  });

  it('is the list of venues for a member of none', () => {
    expect(homeFor(staff)).toBe(ROUTES.venues);
    expect(routeForStep('ready', null, homeFor(staff))).toBe(ROUTES.venues);
    expect(routeForStep('ready', null)).toBe(ROUTES.venues);
  });

  it('still follows a safe ?next= first, and the second factor before any home', () => {
    expect(routeForStep('ready', '/platform/catalog', homeFor(admin))).toBe('/platform/catalog');
    expect(routeForStep('ready', '//evil', homeFor(admin))).toBe(ROUTES.platform);
    expect(routeForStep('mfa-verify', null, homeFor(admin))).toBe(ROUTES.mfaVerify);
  });
});

describe('a member of one venue goes straight to it (A-214, 2)', () => {
  const OWNER = ['member.read', 'analytics.read', 'audit.read', 'order.read'] as const;
  const WAITER = ['order.read', 'order.transition'] as const;
  const membership = (
    venueId: string,
    roles: ('OWNER' | 'WAITER')[],
    venueStatus: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED' = 'ACTIVE',
  ) => ({
    venueId,
    venueStatus,
    roles,
    permissions: [...(roles.includes('OWNER') ? OWNER : []), ...WAITER],
  });
  const member = (...memberships: ReturnType<typeof membership>[]) => ({
    user: { isPlatformAdmin: false },
    memberships,
  });

  it('an owner of one venue: its administration', () => {
    expect(homeFor(member(membership('v1', ['OWNER'])))).toBe('/venues/v1/admin');
  });

  it('an owner who also waits tables: the administration (it has the way to the board)', () => {
    expect(homeFor(member(membership('v1', ['OWNER', 'WAITER'])))).toBe('/venues/v1/admin');
  });

  it('a waiter of one venue: the board', () => {
    expect(homeFor(member(membership('v1', ['WAITER'])))).toBe('/venues/v1/orders');
  });

  it('a member of several venues chooses on the list', () => {
    expect(homeFor(member(membership('v1', ['OWNER']), membership('v2', ['WAITER'])))).toBe(
      ROUTES.venues,
    );
    expect(singleVenueHome([membership('v1', ['OWNER']), membership('v2', ['OWNER'])])).toBeNull();
  });

  it('a venue that is not open is not a home: the list says so', () => {
    expect(homeFor(member(membership('v1', ['OWNER'], 'SUSPENDED')))).toBe(ROUTES.venues);
  });

  it('after sign-in: a safe ?next= first, then the venue', () => {
    const owner = member(membership('v1', ['OWNER']));
    expect(routeForStep('ready', null, homeFor(owner))).toBe('/venues/v1/admin');
    expect(routeForStep('ready', '/account', homeFor(owner))).toBe('/account');
    expect(routeForStep('mfa-verify', null, homeFor(owner))).toBe(ROUTES.mfaVerify);
  });
});

describe('the header (A-213)', () => {
  const me = (isPlatformAdmin: boolean, memberships: number) => ({
    user: { isPlatformAdmin },
    memberships: Array.from({ length: memberships }, () => ({})),
  });

  it('"Lokali" only for a member of more than one venue (or the platform: its console)', () => {
    expect(showsVenuesLink(me(false, 1))).toBe(false);
    expect(showsVenuesLink(me(false, 0))).toBe(false);
    expect(showsVenuesLink(me(false, 2))).toBe(true);
    expect(showsVenuesLink(me(true, 0))).toBe(true);
  });

  it("the waiter's board from the administration only for a WAITER of that venue", () => {
    expect(showsBoardLink(['WAITER'])).toBe(true);
    expect(showsBoardLink(['OWNER'])).toBe(false);
    // A-213 B16: an owner the platform made a waiter too.
    expect(showsBoardLink(['OWNER', 'WAITER'])).toBe(true);
    expect(showsBoardLink(null)).toBe(false);
  });
});

describe('the logo of a legal page goes home (A-223, 2)', () => {
  const membership = (venueId: string, roles: ('OWNER' | 'WAITER')[]) => ({
    venueId,
    venueStatus: 'ACTIVE' as const,
    roles,
    permissions: roles.includes('OWNER')
      ? (['audit.read', 'order.read'] as const)
      : (['order.read'] as const),
  });
  const me = (
    memberships: ReturnType<typeof membership>[],
    { admin = false, mfa = 'NOT_REQUIRED' }: { admin?: boolean; mfa?: string } = {},
  ) =>
    ({
      user: { isPlatformAdmin: admin },
      memberships,
      mfa: { state: mfa },
    }) as unknown as Parameters<typeof legalHome>[0];

  it('nobody signed in: the guest menu, which shows "Skenirajte QR kod" without a session', () => {
    expect(legalHome(null)).toEqual({ href: '/menu', kind: 'guest' });
  });

  it('a waiter: the board; an owner: the administration; the platform: its list', () => {
    expect(legalHome(me([membership('v1', ['WAITER'])]))).toEqual({
      href: '/venues/v1/orders',
      kind: 'board',
    });
    expect(legalHome(me([membership('v1', ['OWNER'])]))).toEqual({
      href: '/venues/v1/admin',
      kind: 'admin',
    });
    expect(legalHome(me([], { admin: true }))).toEqual({ href: ROUTES.platform, kind: 'platform' });
  });

  it('several venues: the list; a second factor still owed: that step', () => {
    expect(legalHome(me([membership('v1', ['WAITER']), membership('v2', ['OWNER'])]))).toEqual({
      href: ROUTES.venues,
      kind: 'venues',
    });
    expect(legalHome(me([membership('v1', ['OWNER'])], { mfa: 'VERIFICATION_REQUIRED' }))).toEqual({
      href: ROUTES.mfaVerify,
      kind: 'signIn',
    });
  });

  it('only ever one of the app’s own pages: nothing from an address can change it', () => {
    const homes = [
      legalHome(null),
      legalHome(me([membership('https://evil.example', ['WAITER'])])),
      legalHome(me([membership('//evil', ['OWNER'])])),
    ];
    for (const home of homes) {
      expect(home.href.startsWith('/')).toBe(true);
      expect(home.href.startsWith('//')).toBe(false);
    }
  });
});
