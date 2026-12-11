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
  readonly setLocalePerUser: RateLimitRule;
  readonly invitePerUser: RateLimitRule;
  /** New login links a platform administrator issues (A-189). */
  readonly loginLinkPerUser: RateLimitRule;
  /** Rendering a QR image costs CPU: creating a table and rotating a code. */
  readonly qrGeneratePerUser: RateLimitRule;
  /** The print shop's ZIP (A-221): every table's code is read and drawn again. */
  readonly qrExportPerUser: RateLimitRule;
  /** Every change of the menu (each takes the venue lock and writes audit rows). */
  readonly menuWritePerUser: RateLimitRule;
  /** Status changes and acknowledgements of orders. */
  readonly orderWritePerUser: RateLimitRule;
  /** Announcing, uploading and processing an image (three calls per image). */
  readonly mediaWritePerUser: RateLimitRule;
  /** Every other change by staff (venue settings, tables, QR codes, members, invitations). */
  readonly staffWritePerUser: RateLimitRule;
  /** Analytics and the audit log: reads that aggregate many rows. */
  readonly reportReadPerUser: RateLimitRule;
  /** Opening venues (platform administrators). */
  readonly platformWritePerUser: RateLimitRule;
  /** A platform administrator editing floor plans: the draft saves itself every few seconds. */
  readonly floorPlanWritePerUser: RateLimitRule;
  /** The platform's catalogue (A-194): entering many products, three calls per picture. */
  readonly catalogWritePerUser: RateLimitRule;
  // Guest endpoints. These FAIL CLOSED when the limiter is unavailable. Per-IP
  // limits are generous on purpose: every guest of a venue on its Wi-Fi shares
  // one public address.
  readonly guestSessionCreatePerIp: RateLimitRule;
  /** One client address at one code: a single phone cannot use up a table's budget. */
  readonly guestSessionCreatePerCodeAndIp: RateLimitRule;
  /** Per scanned code (per table), across all addresses: the backstop against a distributed flood. */
  readonly guestSessionCreatePerCode: RateLimitRule;
  readonly guestReadPerSession: RateLimitRule;
  readonly guestReadPerIp: RateLimitRule;
  /** Menu images: one page shows many, so these are higher than the read limits. */
  readonly guestMediaPerSession: RateLimitRule;
  readonly guestMediaPerIp: RateLimitRule;
  /** Placing orders (the open-order caps are the other half of the spam protection). */
  readonly guestOrderCreatePerSession: RateLimitRule;
  readonly guestOrderCreatePerIp: RateLimitRule;
  /**
   * The location check (A-213 B15): a guest outside may try again, a few
   * times; the venue's Wi-Fi shares one address, so the address limit is wide.
   */
  readonly guestLocationPerSession: RateLimitRule;
  readonly guestLocationPerIp: RateLimitRule;
  /**
   * Opening a realtime connection, per client address (staff and guests share
   * a venue's Wi-Fi). Fails OPEN for staff sockets, CLOSED for guest sockets.
   */
  readonly realtimeConnectPerIp: RateLimitRule;
  /** Errors of a browser, reported without signing in (A-217). Fails CLOSED. */
  readonly clientErrorPerIp: RateLimitRule;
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
  setLocalePerUser: { limit: 60, windowSeconds: 15 * MINUTE },
  invitePerUser: { limit: 30, windowSeconds: 60 * MINUTE },
  loginLinkPerUser: { limit: 30, windowSeconds: 60 * MINUTE },
  qrGeneratePerUser: { limit: 120, windowSeconds: 60 * MINUTE },
  qrExportPerUser: { limit: 20, windowSeconds: 60 * MINUTE },
  menuWritePerUser: { limit: 600, windowSeconds: 10 * MINUTE },
  mediaWritePerUser: { limit: 300, windowSeconds: 10 * MINUTE },
  orderWritePerUser: { limit: 1200, windowSeconds: 10 * MINUTE },
  staffWritePerUser: { limit: 300, windowSeconds: 10 * MINUTE },
  reportReadPerUser: { limit: 120, windowSeconds: 10 * MINUTE },
  platformWritePerUser: { limit: 30, windowSeconds: 60 * MINUTE },
  floorPlanWritePerUser: { limit: 600, windowSeconds: 10 * MINUTE },
  catalogWritePerUser: { limit: 300, windowSeconds: 10 * MINUTE },
  guestSessionCreatePerIp: { limit: 300, windowSeconds: 5 * MINUTE },
  guestSessionCreatePerCodeAndIp: { limit: 10, windowSeconds: 5 * MINUTE },
  guestSessionCreatePerCode: { limit: 60, windowSeconds: 5 * MINUTE },
  guestReadPerSession: { limit: 120, windowSeconds: MINUTE },
  guestReadPerIp: { limit: 1200, windowSeconds: MINUTE },
  guestMediaPerSession: { limit: 600, windowSeconds: MINUTE },
  guestMediaPerIp: { limit: 6000, windowSeconds: MINUTE },
  guestOrderCreatePerSession: { limit: 10, windowSeconds: 10 * MINUTE },
  guestOrderCreatePerIp: { limit: 600, windowSeconds: 10 * MINUTE },
  guestLocationPerSession: { limit: 10, windowSeconds: 10 * MINUTE },
  guestLocationPerIp: { limit: 600, windowSeconds: 10 * MINUTE },
  realtimeConnectPerIp: { limit: 600, windowSeconds: MINUTE },
  clientErrorPerIp: { limit: 30, windowSeconds: 5 * MINUTE },
};
