import { ERROR_HTTP_STATUS, type ErrorCode } from '@tableflow/types';

/**
 * Default English messages. They are for developers and logs: the client shows
 * its own translated text chosen by `code`.
 */
const DEFAULT_MESSAGES: Readonly<Record<ErrorCode, string>> = {
  VALIDATION_FAILED: 'The request is not valid.',
  UNAUTHENTICATED: 'Authentication is required.',
  FORBIDDEN: 'You are not allowed to do this.',
  NOT_FOUND: 'Not found.',
  CONFLICT: 'The request conflicts with the current state.',
  RATE_LIMITED: 'Too many requests. Try again later.',
  SESSION_EXPIRED: 'The session has expired.',
  QR_INVALID: 'This QR code is not valid.',
  INVALID_TRANSITION: 'This status change is not allowed.',
  PRICE_CHANGED: 'Prices have changed.',
  PRODUCT_UNAVAILABLE: 'One or more products are not available.',
  ORDERING_PAUSED: 'Ordering is paused.',
  LOCATION_REQUIRED: 'This venue takes orders only from guests in the venue.',
  IDEMPOTENCY_CONFLICT: 'This idempotency key was used with a different request.',
  VERSION_CONFLICT: 'The resource was changed by someone else.',
  INVALID_CREDENTIALS: 'Invalid e-mail or password.',
  WEAK_PASSWORD: 'The password does not meet the password policy.',
  MFA_REQUIRED: 'Two-factor authentication is required.',
  MFA_INVALID_CODE: 'The code is not valid.',
  ORIGIN_REJECTED: 'The request origin is not allowed.',
  INVITATION_INVALID: 'This invitation is not valid.',
  TOKEN_INVALID: 'This link is not valid or has expired.',
  USER_EXISTS: 'An account with this e-mail already exists.',
  ALREADY_MEMBER: 'This user is already a member.',
  LAST_OWNER: 'A venue must keep at least one owner.',
  INTERNAL_ERROR: 'Something went wrong.',
};

export interface AppErrorOptions {
  /** Machine-readable extras for the client. Never put secrets or raw input here. */
  readonly details?: Readonly<Record<string, unknown>>;
  readonly message?: string;
  readonly cause?: unknown;
  /** Response headers to add (e.g. Retry-After). */
  readonly headers?: Readonly<Record<string, string>>;
}

/** The only error type services throw on purpose. Everything else becomes INTERNAL_ERROR. */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: Readonly<Record<string, unknown>>;
  readonly headers: Readonly<Record<string, string>>;

  constructor(code: ErrorCode, options: AppErrorOptions = {}) {
    super(
      options.message ?? DEFAULT_MESSAGES[code],
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'AppError';
    this.code = code;
    this.status = ERROR_HTTP_STATUS[code];
    this.details = options.details ?? {};
    this.headers = options.headers ?? {};
  }
}

export function defaultMessage(code: ErrorCode): string {
  return DEFAULT_MESSAGES[code];
}
