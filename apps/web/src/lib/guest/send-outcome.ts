import { ApiError, NetworkError } from '@tableflow/api-client';
import type { SendOutcome } from './checkout.ts';

/**
 * What a failed send means. A refusal (4xx with the error envelope, including
 * 409 busy and 429) created nothing: the server rolls the whole attempt back.
 * No answer, or a 5xx, might have come after the order was stored.
 */
export function failureOutcome(error: unknown): Exclude<SendOutcome, 'created'> {
  if (error instanceof NetworkError) return 'unknown';
  if (error instanceof ApiError && error.status >= 500) return 'unknown';
  return 'refused';
}
