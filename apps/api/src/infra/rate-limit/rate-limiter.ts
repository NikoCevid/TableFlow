/**
 * Fixed-window rate limiter port.
 *
 * `hit` counts one attempt and says whether it is within the limit. The
 * increment and the expiry are atomic in every implementation.
 */
export interface RateLimitResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly retryAfterSeconds: number;
}

export interface RateLimiter {
  hit(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult>;
}

/** One rule of a route: how many attempts per window, counted per what. */
export interface RateLimitRule {
  readonly limit: number;
  readonly windowSeconds: number;
}

/**
 * Limits of the authentication and invitation endpoints. Injected (RATE_LIMITS) so that
 * deployments can tune them and tests can lower or raise them.
 *
 * Note: the per-e-mail login limit is deliberately not below MAX_FAILED_LOGINS,
 * so the database lockout (10 consecutive failures) is reachable and is the
 * protection that still holds when Redis is down (auth limits fail OPEN).
 */
export interface RateLimits {
  readonly loginPerIp: RateLimitRule;
  readonly loginPerEmail: RateLimitRule;
  readonly mfaVerifyPerSession: RateLimitRule;
  readonly mfaVerifyPerUser: RateLimitRule;
  readonly forgotPasswordPerIp: RateLimitRule;
  readonly forgotPasswordPerEmail: RateLimitRule;
  readonly resetPasswordPerIp: RateLimitRule;
  readonly acceptInvitationPerIp: RateLimitRule;
  readonly changePasswordPerUser: RateLimitRule;
  readonly invitePerUser: RateLimitRule;
}

const MINUTE = 60;

export const DEFAULT_RATE_LIMITS: RateLimits = {
  loginPerIp: { limit: 30, windowSeconds: 15 * MINUTE },
  loginPerEmail: { limit: 15, windowSeconds: 15 * MINUTE },
  mfaVerifyPerSession: { limit: 5, windowSeconds: 5 * MINUTE },
  mfaVerifyPerUser: { limit: 10, windowSeconds: 15 * MINUTE },
  forgotPasswordPerIp: { limit: 10, windowSeconds: 15 * MINUTE },
  forgotPasswordPerEmail: { limit: 3, windowSeconds: 60 * MINUTE },
  resetPasswordPerIp: { limit: 10, windowSeconds: 15 * MINUTE },
  acceptInvitationPerIp: { limit: 20, windowSeconds: 15 * MINUTE },
  changePasswordPerUser: { limit: 10, windowSeconds: 15 * MINUTE },
  invitePerUser: { limit: 30, windowSeconds: 60 * MINUTE },
};
