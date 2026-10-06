import type { Env } from '@tableflow/config';
import { describe, expect, it } from 'vitest';
import { rateLimitsFor } from '../../src/app.module.ts';
import { DEFAULT_RATE_LIMITS } from '../../src/infra/rate-limit/rate-limiter.ts';

const env = (rateLimitOverrides: Env['rateLimitOverrides']) => ({ rateLimitOverrides }) as Env;

describe('rateLimitsFor (RATE_LIMIT_OVERRIDES)', () => {
  it('returns the defaults when nothing is overridden', () => {
    expect(rateLimitsFor(env({}))).toEqual(DEFAULT_RATE_LIMITS);
  });

  it('replaces exactly the named rules', () => {
    const limits = rateLimitsFor(
      env({
        guestSessionCreatePerIp: { limit: 500, windowSeconds: 60 },
        loginPerEmail: { limit: 20, windowSeconds: 900 },
      }),
    );
    expect(limits.guestSessionCreatePerIp).toEqual({ limit: 500, windowSeconds: 60 });
    expect(limits.loginPerEmail).toEqual({ limit: 20, windowSeconds: 900 });
    expect(limits.loginPerIp).toEqual(DEFAULT_RATE_LIMITS.loginPerIp);
    // The defaults themselves are not modified.
    expect(DEFAULT_RATE_LIMITS.guestSessionCreatePerIp).not.toEqual({
      limit: 500,
      windowSeconds: 60,
    });
  });

  it.each(['loginPerIP', 'typo', 'toString', 'constructor', 'hasOwnProperty'])(
    'stops the application for the unknown rule %j instead of leaving a default in place',
    (name) => {
      expect(() => rateLimitsFor(env({ [name]: { limit: 1, windowSeconds: 1 } }))).toThrow(
        /unknown rate limit rule/,
      );
    },
  );

  it('the documented defaults: per-address budgets are narrower than shared ones', () => {
    const d = DEFAULT_RATE_LIMITS;
    expect(d.guestSessionCreatePerCodeAndIp.limit).toBeLessThan(d.guestSessionCreatePerIp.limit);
    expect(d.guestSessionCreatePerCodeAndIp.limit).toBeLessThan(d.guestSessionCreatePerCode.limit);
    expect(d.guestReadPerSession.limit).toBeLessThan(d.guestReadPerIp.limit);
  });
});
