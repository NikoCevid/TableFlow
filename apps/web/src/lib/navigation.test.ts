import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ROUTES,
  homeFor,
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
