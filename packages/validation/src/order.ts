import { MONEY_MAX_MINOR_UNITS, ORDER_LIMITS } from '@tableflow/shared';
import { ORDER_STATUSES } from '@tableflow/types';
import { z } from 'zod';
import {
  cancelReasonSchema,
  cursorPaginationSchema,
  guestNoteSchema,
  quantitySchema,
  uuidSchema,
} from './primitives.ts';

/**
 * Request bodies of the order endpoints.
 *
 * A guest sends only WHAT they want: product ids, quantities and the chosen
 * modifiers. Prices are never accepted from the client; `expectedTotal` is the
 * total the guest saw and agreed to, used only to detect that prices changed
 * in the meantime.
 */

const orderLineSchema = z
  .object({
    productId: uuidSchema,
    quantity: quantitySchema,
    modifierIds: z.array(uuidSchema).max(ORDER_LIMITS.modifiersPerLine, 'too_many').default([]),
  })
  .strict();

export const createOrderSchema = z
  .object({
    items: z.array(orderLineSchema).min(1, 'too_small').max(ORDER_LIMITS.linesPerOrder, 'too_many'),
    guestNote: guestNoteSchema.optional(),
    /** The total the guest was shown, in minor units. Not a price: a consent check. */
    expectedTotal: z
      .number({ invalid_type_error: 'must_be_integer', required_error: 'required' })
      .int('must_be_integer')
      .min(0, 'must_not_be_negative')
      .max(MONEY_MAX_MINOR_UNITS, 'too_large'),
  })
  .strict();

/**
 * `Idempotency-Key`: a UUID the client generates when the guest enters the
 * checkout, and sends again with every retry of the same order.
 */
export const idempotencyKeySchema = uuidSchema;

/** Statuses an order can be moved INTO (it is born PENDING). */
const TARGET_STATUSES = ORDER_STATUSES.filter((status) => status !== 'PENDING') as [
  Exclude<(typeof ORDER_STATUSES)[number], 'PENDING'>,
  ...Exclude<(typeof ORDER_STATUSES)[number], 'PENDING'>[],
];

/** POST /venues/:venueId/orders/:orderId/transitions */
export const transitionOrderSchema = z
  .object({
    to: z.enum(TARGET_STATUSES, { errorMap: () => ({ message: 'invalid_status' }) }),
    /** Required when cancelling an order the venue has already accepted. */
    reason: cancelReasonSchema.optional(),
  })
  .strict();

const statusList = z
  .string()
  .transform((value) => value.split(','))
  .pipe(
    z
      .array(z.enum(ORDER_STATUSES, { errorMap: () => ({ message: 'invalid_status' }) }))
      .min(1)
      .max(6),
  );

/** GET /venues/:venueId/orders */
export const listOrdersQuerySchema = cursorPaginationSchema
  .extend({
    /** Comma-separated statuses, e.g. `PENDING,CONFIRMED`. */
    status: statusList.optional(),
    /** Only orders that are not DELIVERED or CANCELLED. */
    active: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    /** A business date, `YYYY-MM-DD`. */
    businessDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'invalid_date')
      .refine(
        (value) =>
          !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
          new Date(`${value}T00:00:00Z`).toISOString().startsWith(value),
        'invalid_date',
      )
      .optional(),
    tableId: uuidSchema.optional(),
  })
  .strict();

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type TransitionOrderInput = z.infer<typeof transitionOrderSchema>;
export type ListOrdersQuery = z.infer<typeof listOrdersQuerySchema>;
