/**
 * Guest access: QR codes and anonymous guest sessions.
 *
 * A QR code encodes `<web origin>/t/<token>`. The token is a 256-bit opaque
 * value; the database stores only its SHA-256 and a short non-secret prefix.
 */

/** Cookie of an anonymous guest session. Separate from the staff cookie on purpose. */
export const GUEST_COOKIE_NAME = 'tf_guest';

/**
 * Prefix the guest cookie carries where the browser can enforce it (HTTPS and
 * no cookie domain). A `__Host-` cookie can only be set by the exact host,
 * over HTTPS, for the whole site: a sibling subdomain cannot plant one.
 */
export const HOST_COOKIE_PREFIX = '__Host-';

/** Path of the QR landing page in the web app. */
export const QR_PATH_PREFIX = '/t/';

/** Length of the non-secret token prefix kept for display and support. */
export const QR_TOKEN_PREFIX_LENGTH = 8;

/**
 * Upper bound of the optional grace period during which a rotated QR code
 * still works (also a CHECK constraint on qr_codes).
 */
export const MAX_QR_GRACE_MINUTES = 24 * 60;

/**
 * Live (not deleted) tables one venue may have. Far above any real café, low
 * enough that the table list can be returned whole and that one account cannot
 * fill storage with QR images.
 */
export const MAX_TABLES_PER_VENUE = 500;

/**
 * A guest session's last_seen_at is written at most this often. It is also
 * what the idle limit is measured from (A-212 D), so it is a minute: the limit
 * holds to the minute, at one small write a minute per guest who is active.
 */
export const GUEST_SESSION_TOUCH_INTERVAL_SECONDS = 60;

/**
 * Why a guest session was ended, as the guest is told it (A-212 D). `idle`:
 * no activity for the venue's idle limit (decided on each request, never
 * stored); `nobody_at_table`: staff rejected an order of the session with
 * "Nema nikoga za stolom" (stored on the session, mirrored by a CHECK);
 * `lifetime`: the venue's session lifetime is over (`guest_session_ttl_minutes`,
 * 3 hours by default, decided from `expires_at`, never stored);
 * `table_finished`: a waiter pressed "Dovršeno" for the table (A-212 C; stored,
 * mirrored by the CHECK).
 */
export const GUEST_SESSION_END_REASONS = [
  'idle',
  'nobody_at_table',
  'lifetime',
  'table_finished',
] as const;
export type GuestSessionEndReason = (typeof GUEST_SESSION_END_REASONS)[number];

/** The URL a QR code encodes. `webOrigin` has no trailing slash (validated by config). */
export function qrUrl(webOrigin: string, token: string): string {
  return `${webOrigin}${QR_PATH_PREFIX}${token}`;
}

export type QrCodeState = 'ACTIVE' | 'ROTATED' | 'REVOKED';

/**
 * Whether a QR code can be used right now: ACTIVE, or ROTATED inside its grace
 * period. The single definition used both for scanning a code and for keeping
 * the sessions created from it alive.
 */
export function isQrCodeUsable(status: QrCodeState, graceUntil: Date | null, now: Date): boolean {
  if (status === 'ACTIVE') return true;
  if (status === 'ROTATED') return graceUntil !== null && graceUntil > now;
  return false;
}
