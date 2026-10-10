import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ROUTES, routeForStep, safeNextPath, stepFor, withNext } from './navigation.ts';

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
