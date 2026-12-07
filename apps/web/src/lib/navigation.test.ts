import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ROUTES,
  homeFor,
  routeForStep,
  safeNextPath,
  showsBoardLink,
  showsVenuesLink,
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
  const admin = { user: { isPlatformAdmin: true } };
  const staff = { user: { isPlatformAdmin: false } };

  it('is the platform list for a platform administrator, never the empty /venues', () => {
    expect(homeFor(admin)).toBe(ROUTES.platform);
    expect(routeForStep('ready', null, homeFor(admin))).toBe(ROUTES.platform);
  });

  it('is the venues of a member for everyone else', () => {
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
