import { SetMetadata } from '@nestjs/common';
import type { RateLimits } from '../../infra/rate-limit/rate-limiter.ts';

/**
 * What an attempt is counted against:
 *  - ip:      the client address (as an HMAC, never raw);
 *  - session: the authenticated session;
 *  - user:    the authenticated user;
 *  - email:   the `email` field of the JSON body (login, forgot password);
 *  - guest:   the guest session;
 *  - qrToken: the `token` field of the JSON body when it has the shape of a QR
 *             token (creating a guest session), i.e. per scanned code;
 *  - qrTokenAndIp: one client address at one code.
 *  - device:  the paired kitchen device (A-205 phase 2e).
 * A rule whose subject is absent from the request is skipped.
 *
 * Rules run in the order given and stop at the first refusal (see RateLimitGuard).
 */
export type RateLimitSubject =
  'ip' | 'session' | 'user' | 'email' | 'guest' | 'qrToken' | 'qrTokenAndIp' | 'device';

export interface RateLimitSpec {
  /** Which entry of the injected RateLimits table applies. */
  readonly rule: keyof RateLimits;
  readonly by: RateLimitSubject;
  /**
   * What to do when the limiter itself is unavailable (Redis down).
   *  - open:   let the request through. For authentication endpoints, where the
   *            database lockout still protects accounts.
   *  - closed: refuse. For anonymous guest endpoints (phase 3).
   */
  readonly onLimiterFailure: 'open' | 'closed';
}

export const RATE_LIMIT_KEY = 'tableflow:rateLimit';

export const RateLimit = (...specs: RateLimitSpec[]) => SetMetadata(RATE_LIMIT_KEY, specs);
