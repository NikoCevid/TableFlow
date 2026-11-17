import { idempotencyKeySchema } from '@tableflow/validation';
import { AppError } from '../errors/app-error.ts';

/** Response header of an answer that repeats an earlier identical request. */
export const IDEMPOTENT_REPLAY_HEADER = 'Idempotent-Replayed';

/** The request's `Idempotency-Key` (a UUID), or VALIDATION_FAILED naming the header. */
export function requireIdempotencyKey(header: unknown): string {
  const parsed = idempotencyKeySchema.safeParse(header);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', {
      details: {
        issues: [
          {
            path: 'headers.idempotency-key',
            message: typeof header === 'string' && header !== '' ? 'invalid' : 'required',
          },
        ],
      },
    });
  }
  return parsed.data;
}
