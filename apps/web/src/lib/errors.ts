import { ApiError, NetworkError } from '@tableflow/api-client';
import { ERROR_CODES, type ErrorCode } from '@tableflow/types';

/**
 * The message key for any failure. The API answers with error CODES; texts
 * live in messages/<locale>.json under `errors.<CODE>`. A failure the client
 * cannot classify is never shown as a success: it says that the result is
 * unknown.
 */
export type ErrorKey = `errors.${ErrorCode}` | 'errors.NETWORK' | 'errors.UNKNOWN';

export function errorKey(error: unknown): ErrorKey {
  if (error instanceof ApiError) return `errors.${error.code}`;
  if (error instanceof NetworkError) return 'errors.NETWORK';
  return 'errors.UNKNOWN';
}

export function errorCode(error: unknown): ErrorCode | null {
  return error instanceof ApiError ? error.code : null;
}

/** Seconds to wait before trying again, when the API says so (`details.retry_after_seconds`). */
export function retryAfterSeconds(error: unknown): number | null {
  if (!(error instanceof ApiError)) return null;
  const value = error.details.retry_after_seconds;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export const ALL_ERROR_KEYS: readonly ErrorKey[] = [
  ...ERROR_CODES.map((code) => `errors.${code}` as const),
  'errors.NETWORK',
  'errors.UNKNOWN',
];
