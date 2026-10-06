/**
 * Guest access: QR codes and anonymous guest sessions.
 *
 * A QR code encodes `<web origin>/t/<token>`. The token is a 256-bit opaque
 * value; the database stores only its SHA-256 and a short non-secret prefix.
 */

/** Cookie of an anonymous guest session. Separate from the staff cookie on purpose. */
export const GUEST_COOKIE_NAME = 'tf_guest';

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
 * Active guest sessions one table may have at once. A table seats a handful of
 * people; a statically printed code can be photographed, so the number of
 * simultaneous sessions it can mint is bounded in the database, independently
 * of the rate limiter.
 */
export const MAX_ACTIVE_GUEST_SESSIONS_PER_TABLE = 40;

/**
 * Live (not deleted) tables one venue may have. Far above any real café, low
 * enough that the table list can be returned whole and that one account cannot
 * fill storage with QR images.
 */
export const MAX_TABLES_PER_VENUE = 500;

/** A guest session's last_seen_at is written at most this often. */
export const GUEST_SESSION_TOUCH_INTERVAL_SECONDS = 300;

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
