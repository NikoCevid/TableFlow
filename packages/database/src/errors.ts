/**
 * SQLSTATE codes raised by TableFlow triggers and functions (see the header of
 * PART 2 in the initial migration). Services map these to API error codes;
 * nothing else in the codebase should hard-code a SQLSTATE.
 */
export const DB_ERROR_CODES = {
  /** Append-only table: UPDATE / DELETE / TRUNCATE refused. */
  APPEND_ONLY: 'TF001',
  /** An immutable column was changed. */
  IMMUTABLE_COLUMN: 'TF002',
  /** The order state machine does not allow this status change. */
  INVALID_ORDER_TRANSITION: 'TF003',
  /** The order is DELIVERED or CANCELLED and frozen. */
  ORDER_TERMINAL: 'TF004',
  /** An order must be created as a clean PENDING order with version 0. */
  INVALID_INITIAL_ORDER: 'TF005',
  /** The guest session does not belong to the order's table and venue. */
  GUEST_SESSION_MISMATCH: 'TF006',
  /** cancel_reason is mandatory when cancelling an accepted order. */
  CANCEL_REASON_REQUIRED: 'TF007',
  /** Order or line totals do not match their parts (checked at COMMIT). */
  TOTALS_MISMATCH: 'TF008',
  /** A product image must be a READY media asset that is not deleted. */
  IMAGE_NOT_READY: 'TF009',
  /** A media asset that a live product shows cannot be deleted. */
  MEDIA_IN_USE: 'TF010',
  /** A media asset must be created as a PENDING upload. */
  INVALID_INITIAL_MEDIA: 'TF011',
  /** A new login link (A-189): no such active member of the venue. */
  LOGIN_LINK_NO_MEMBER: 'TF012',
  /** A new login link is never issued for a platform administrator. */
  LOGIN_LINK_PLATFORM_ADMIN: 'TF013',
  /** A new login link is never issued for someone who belongs to another venue too. */
  LOGIN_LINK_OTHER_VENUES: 'TF014',
  /** A platform administrator's second factor is required and cannot be turned off (A-192). */
  MFA_REQUIRED_FOR_ACCOUNT: 'TF015',
  /** There is no confirmed second factor to turn off. */
  MFA_NOT_ENROLLED: 'TF016',
  /** A platform administrator and a live venue membership exclude each other (A-195). */
  PLATFORM_ADMIN_MEMBERSHIP: 'TF017',
  /** Every cancellation says what the guest is told: cancel_reason_code (A-201 contract). */
  CANCEL_REASON_CODE_REQUIRED: 'TF018',
  /** Order version compare-and-swap lost (standard serialization_failure). */
  VERSION_CONFLICT: '40001',
  /** Caller is not a platform administrator (standard insufficient_privilege). */
  INSUFFICIENT_PRIVILEGE: '42501',
  /** Row violates a Row Level Security policy (same standard code as above). */
  RLS_VIOLATION: '42501',
  UNIQUE_VIOLATION: '23505',
  FOREIGN_KEY_VIOLATION: '23503',
  CHECK_VIOLATION: '23514',
  NOT_NULL_VIOLATION: '23502',
} as const;

export type DbErrorCode = (typeof DB_ERROR_CODES)[keyof typeof DB_ERROR_CODES];

const SQLSTATE = /^[0-9A-Z]{5}$/;
/** Prisma's own error codes (P2002, P2034, ...) share the 5-character shape. */
const PRISMA_CODE = /^P\d{4}$/;

/**
 * Extracts the PostgreSQL SQLSTATE from an error thrown by `pg` or by Prisma
 * on the `pg` driver adapter.
 *
 *   pg:     error.code
 *   Prisma: error.meta.driverAdapterError.cause.originalCode
 *           (error.code is Prisma's own code, e.g. P2034, and is ignored)
 */
export function sqlStateOf(error: unknown): string | undefined {
  const chain: Record<string, unknown>[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === 'object' && current !== null; depth += 1) {
    const candidate = current as Record<string, unknown>;
    chain.push(candidate);
    const meta = candidate.meta;
    const adapterError =
      typeof meta === 'object' && meta !== null
        ? (meta as Record<string, unknown>).driverAdapterError
        : undefined;
    current = adapterError ?? candidate.cause;
  }

  for (const candidate of chain) {
    const original = candidate.originalCode;
    if (typeof original === 'string' && SQLSTATE.test(original)) return original;
  }
  for (const candidate of chain) {
    const code = candidate.code;
    if (typeof code === 'string' && SQLSTATE.test(code) && !PRISMA_CODE.test(code)) return code;
  }
  return undefined;
}
