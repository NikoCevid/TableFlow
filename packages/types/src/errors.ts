/**
 * Catalogue of API error codes. The API returns codes; the client translates
 * them (next-intl). Never add free-form error strings outside this catalogue.
 */
export const ERROR_CODES = [
  'VALIDATION_FAILED',
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'RATE_LIMITED',
  'SESSION_EXPIRED',
  'QR_INVALID',
  'INVALID_TRANSITION',
  'PRICE_CHANGED',
  'PRODUCT_UNAVAILABLE',
  'ORDERING_PAUSED',
  /** A-213 B15: the venue checks that guests are in the café, and this session is not cleared. */
  'LOCATION_REQUIRED',
  'IDEMPOTENCY_CONFLICT',
  'VERSION_CONFLICT',
  'INVALID_CREDENTIALS',
  'WEAK_PASSWORD',
  'MFA_REQUIRED',
  'MFA_INVALID_CODE',
  'ORIGIN_REJECTED',
  'INVITATION_INVALID',
  'TOKEN_INVALID',
  'USER_EXISTS',
  'ALREADY_MEMBER',
  'LAST_OWNER',
  'INTERNAL_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** HTTP status each error code maps to. The exception filter is the only consumer. */
export const ERROR_HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  VALIDATION_FAILED: 422,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  SESSION_EXPIRED: 401,
  QR_INVALID: 404,
  INVALID_TRANSITION: 409,
  PRICE_CHANGED: 409,
  PRODUCT_UNAVAILABLE: 409,
  ORDERING_PAUSED: 409,
  LOCATION_REQUIRED: 403,
  IDEMPOTENCY_CONFLICT: 422,
  VERSION_CONFLICT: 409,
  INVALID_CREDENTIALS: 401,
  WEAK_PASSWORD: 422,
  MFA_REQUIRED: 403,
  MFA_INVALID_CODE: 401,
  ORIGIN_REJECTED: 403,
  INVITATION_INVALID: 404,
  TOKEN_INVALID: 400,
  USER_EXISTS: 409,
  ALREADY_MEMBER: 409,
  LAST_OWNER: 409,
  INTERNAL_ERROR: 500,
};

/** Standard error envelope returned by every API endpoint. Never contains a stack trace. */
export interface ApiErrorBody {
  readonly error: {
    readonly code: ErrorCode;
    readonly message: string;
    readonly details: Readonly<Record<string, unknown>>;
    readonly request_id: string;
  };
}
