import { z } from 'zod';
import { typeError } from './primitives.ts';

/** Largest seq a venue can reach in practice; also keeps the value a safe integer. */
const MAX_SEQ = Number.MAX_SAFE_INTEGER;

/**
 * GET /venues/:venueId/events: what the client missed while it was not
 * connected. `after` is the last seq the client has seen; without it the
 * answer only tells the current position (`lastSeq`).
 */
export const listEventsQuerySchema = z
  .object({
    after: z
      .string()
      .regex(/^\d{1,16}$/, 'must_be_integer')
      .transform(Number)
      .pipe(z.number().int().min(0).max(MAX_SEQ, 'too_large'))
      .optional(),
    limit: z.coerce
      .number(typeError('must_be_integer'))
      .int('must_be_integer')
      .min(1, 'too_small')
      .max(500, 'too_large')
      .default(200),
  })
  .strict();
export type ListEventsQuery = z.infer<typeof listEventsQuerySchema>;
