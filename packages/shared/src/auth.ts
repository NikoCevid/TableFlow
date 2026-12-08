/**
 * Authentication constants and pure helpers shared by the API, the seed and
 * (for hints only) the web app. Nothing here is a secret.
 */

/** Argon2id parameters: the OWASP minimum (m = 19456 KiB, t = 2, p = 1). */
export const ARGON2ID_PARAMS = {
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
} as const;

export const SESSION_COOKIE_NAME = 'tf_session';

/** Consecutive failed logins before the account is locked, and for how long. */
export const MAX_FAILED_LOGINS = 10;
export const LOGIN_LOCK_MINUTES = 15;

/** Consecutive failed second-factor verifications before the factor is locked. */
export const MAX_FAILED_MFA_ATTEMPTS = 5;
export const MFA_LOCK_MINUTES = 15;

/** Pending invitations a venue may have at once (bounds invitation e-mail abuse). */
export const MAX_PENDING_INVITATIONS_PER_VENUE = 50;

export const PASSWORD_RESET_TTL_MINUTES = 60;
export const INVITATION_TTL_DAYS = 7;
/**
 * A platform administrator's invitation or new login link (A-189): used once.
 * Seven days since A-212, as long as an invitation (it was one day): the owner
 * of a café set up on a Monday may first sit down with it at the weekend.
 */
export const PLATFORM_LINK_TTL_DAYS = INVITATION_TTL_DAYS;

/** A session's last_seen_at / sliding expiry is written at most this often. */
export const SESSION_TOUCH_INTERVAL_SECONDS = 300;

/**
 * A platform administrator's session is stricter (A-214, 8): it can set up
 * any venue. It ends after this many minutes without a request (or the
 * deployment's SESSION_IDLE_MINUTES, if shorter), ...
 */
export const PLATFORM_SESSION_IDLE_MINUTES = 30;
/** ... after this many hours whatever happens (or SESSION_ABSOLUTE_HOURS, if shorter), ... */
export const PLATFORM_SESSION_ABSOLUTE_HOURS = 8;
/** ... its activity is written this often, so the idle limit is kept to the minute, ... */
export const PLATFORM_SESSION_TOUCH_INTERVAL_SECONDS = 60;
// ... and its cookie has no expiry: the browser forgets it when it closes.
// Waiters and owners keep the deployment's limits and a cookie that lasts
// (a tablet at the bar must not ask to sign in all the time).

export const TOTP = {
  issuer: 'TableFlow',
  algorithm: 'SHA1',
  digits: 6,
  periodSeconds: 30,
  /** Accept the previous and the next time step (clock drift). */
  window: 1,
  secretBytes: 20,
} as const;

// ---------------------------------------------------------------------------
// Password policy
// ---------------------------------------------------------------------------

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
export const PASSWORD_MIN_DISTINCT_CHARACTERS = 5;

export type PasswordPolicyViolation =
  'too_short' | 'too_long' | 'too_few_distinct_characters' | 'equals_email';

/**
 * Returns every rule the password breaks (empty = acceptable). Length is
 * counted in Unicode code points, so a passphrase with non-ASCII letters is
 * measured the way a person counts it.
 */
export function checkPasswordPolicy(password: string, email?: string): PasswordPolicyViolation[] {
  const violations: PasswordPolicyViolation[] = [];
  // Counted in code points, not UTF-16 units, so an emoji is one character.
  const characters = Array.from(password);
  if (characters.length < PASSWORD_MIN_LENGTH) violations.push('too_short');
  if (characters.length > PASSWORD_MAX_LENGTH) violations.push('too_long');
  if (new Set(characters).size < PASSWORD_MIN_DISTINCT_CHARACTERS) {
    violations.push('too_few_distinct_characters');
  }
  if (password.trim().toLowerCase() === email?.trim().toLowerCase()) {
    violations.push('equals_email');
  }
  return violations;
}

// ---------------------------------------------------------------------------
// MFA recovery codes
// ---------------------------------------------------------------------------

export const RECOVERY_CODE_COUNT = 10;

/** No 0/O, 1/I/L: a code read from paper cannot be mistyped into another valid character. */
export const RECOVERY_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const RECOVERY_CODE_FORMAT = new RegExp(
  `^[${RECOVERY_CODE_ALPHABET}]{5}-[${RECOVERY_CODE_ALPHABET}]{5}$`,
);

/**
 * Canonical form of a recovery code as typed by a person: uppercase, without
 * spaces, with the dash in place. Returns undefined when it cannot be a code.
 */
export function normaliseRecoveryCode(input: string): string | undefined {
  const compact = input.toUpperCase().replace(/[\s-]/g, '');
  if (compact.length !== 10) return undefined;
  const code = `${compact.slice(0, 5)}-${compact.slice(5)}`;
  return RECOVERY_CODE_FORMAT.test(code) ? code : undefined;
}

/**
 * Formats 10 random bytes as XXXXX-XXXXX. The caller supplies the bytes from a
 * CSPRNG. 256 is not a multiple of the alphabet size, so bytes at or above the
 * largest multiple are rejected (no modulo bias): returns undefined and the
 * caller draws again.
 */
export function recoveryCodeFromBytes(bytes: Uint8Array): string | undefined {
  if (bytes.length !== 10) throw new RangeError('Expected exactly 10 bytes');
  const size = RECOVERY_CODE_ALPHABET.length;
  const limit = Math.floor(256 / size) * size;
  let code = '';
  for (const [index, byte] of bytes.entries()) {
    if (byte >= limit) return undefined;
    code += RECOVERY_CODE_ALPHABET.charAt(byte % size);
    if (index === 4) code += '-';
  }
  return code;
}
