import {
  MAX_QR_GRACE_MINUTES,
  MAX_TABLES_PER_QR_EXPORT,
  tableNumberRange,
} from '@tableflow/shared';
import { z } from 'zod';
import { opaqueTokenSchema, singleLineText, typeError, uuidSchema } from './primitives.ts';
import { coordinateSchema } from './venue.ts';

/** Limits mirror the CHECK constraints on `tables`. */
export const TABLE_LIMITS = {
  number: { min: 1, max: 16 },
  name: { min: 1, max: 80 },
  area: { min: 1, max: 80 },
  capacity: { min: 1, max: 1000 },
} as const;

const capacity = z
  .number(typeError('must_be_integer'))
  .int('must_be_integer')
  .min(TABLE_LIMITS.capacity.min, 'too_small')
  .max(TABLE_LIMITS.capacity.max, 'too_large');

const flag = z.boolean(typeError('must_be_boolean'));

const tableFields = {
  /** Free-form label printed on the table ("7", "T2", "Šank 1"). Unique among live tables of the venue. */
  number: singleLineText(TABLE_LIMITS.number.min, TABLE_LIMITS.number.max),
  name: singleLineText(TABLE_LIMITS.name.min, TABLE_LIMITS.name.max).nullable(),
  capacity: capacity.nullable(),
  area: singleLineText(TABLE_LIMITS.area.min, TABLE_LIMITS.area.max).nullable(),
  /** An inactive table does not exist for guests: its QR code answers like an unknown one. */
  active: flag,
  /** Pauses ordering on this table only (e.g. a photographed code is being abused). */
  orderingEnabled: flag,
};

/** POST /venues/:venueId/tables. A QR code is generated together with the table. */
export const createTableSchema = z
  .object({
    number: tableFields.number,
    name: tableFields.name.optional(),
    capacity: tableFields.capacity.optional(),
    area: tableFields.area.optional(),
    active: tableFields.active.optional(),
    orderingEnabled: tableFields.orderingEnabled.optional(),
  })
  .strict();

/** POST /venues/:venueId/qr-export (A-221). Without `tableIds`: every table in use. */
export const qrExportSchema = z
  .object({
    tableIds: z
      .array(uuidSchema)
      .min(1, 'too_few')
      .max(MAX_TABLES_PER_QR_EXPORT, 'too_many')
      .refine((ids) => new Set(ids).size === ids.length, 'duplicate_ids')
      .optional(),
  })
  .strict();
export type QrExportInput = z.output<typeof qrExportSchema>;

/**
 * POST /venues/:venueId/tables/batch (A-212), with an Idempotency-Key:
 *  - `next`: "Dodaj još jedan", a copy of the table added last (capacity,
 *    area, active, ordering) under the next free number in its format;
 *  - `range`: "Dodaj više", every number from `from` to `to` (at most
 *    MAX_TABLES_PER_BATCH) in `from`'s format; numbers that exist are skipped.
 */
export const createTablesBatchSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('next') }).strict(),
  z
    .object({
      kind: z.literal('range'),
      from: tableFields.number,
      to: tableFields.number,
      capacity: tableFields.capacity.optional(),
      area: tableFields.area.optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      const range = tableNumberRange(value.from, value.to);
      if (!range.ok)
        ctx.addIssue({ code: 'custom', path: ['to'], message: `range_${range.problem}` });
    }),
]);

/**
 * PATCH /venues/:venueId/tables/:tableId. Any subset, at least one field. Needs
 * If-Match. Not the pause (A-213): that is the evening's switch, PUT .../ordering.
 */
const { orderingEnabled: _pause, ...settableFields } = tableFields;
export const updateTableSchema = z
  .object(settableFields)
  .partial()
  .strict()
  .refine(
    // A key that is present but undefined (not reachable from JSON) is not a change.
    (value) => (Object.values(value) as unknown[]).some((entry) => entry !== undefined),
    'nothing_to_update',
  );

/**
 * PUT /venues/:venueId/tables/:tableId/ordering (A-212 B): pause or resume QR
 * ordering on one table, and nothing else.
 */
export const tableOrderingSchema = z
  .object({ orderingEnabled: z.boolean(typeError('must_be_boolean')) })
  .strict();
export type TableOrderingInput = z.infer<typeof tableOrderingSchema>;

/** A table has far fewer open orders than this; a list longer is refused. */
export const TABLE_FINISH_MAX_ORDERS = 200;
/** How long a "Dovršeno" may have waited for "Poništi" before it was sent (ms). */
export const TABLE_FINISH_MAX_HELD_MS = 10 * 60_000;

/**
 * POST /venues/:venueId/tables/:tableId/finish (A-214, 3), all optional:
 * - `orderIds`: the accepted orders the waiter saw when pressing "Dovršeno".
 *   Only these are delivered; one accepted after the press stays accepted.
 * - `heldMs`: how long the board held the request for "Poništi". A guest who
 *   scanned the table's code within that time keeps the session.
 * Without a body: every accepted order of the table, as in A-212 C.
 */
export const tableFinishBodySchema = z
  .object({
    orderIds: z
      .array(uuidSchema, typeError('must_be_array'))
      .max(TABLE_FINISH_MAX_ORDERS, 'too_many')
      .optional(),
    heldMs: z
      .number(typeError('must_be_integer'))
      .int('must_be_integer')
      .min(0, 'too_small')
      .max(TABLE_FINISH_MAX_HELD_MS, 'too_large')
      .optional(),
  })
  .strict()
  .optional();
export type TableFinishInput = z.infer<typeof tableFinishBodySchema>;

/**
 * POST /venues/:venueId/tables/:tableId/qr/rotate.
 * `graceMinutes` keeps the OLD code working for that long (0 = it stops working at once).
 */
export const rotateQrSchema = z
  .object({
    graceMinutes: z
      .number(typeError('must_be_integer'))
      .int('must_be_integer')
      .min(0, 'too_small')
      .max(MAX_QR_GRACE_MINUTES, 'too_large')
      .default(0),
  })
  .strict();

/** POST /guest/sessions: the token read from the scanned QR code. */
export const createGuestSessionSchema = z
  .object({
    token: opaqueTokenSchema,
    /**
     * The guest confirmed moving to the scanned table. Without it, a browser
     * that already sits at ANOTHER table gets 409 `other_table` and is asked.
     */
    switchTable: z.boolean().optional(),
  })
  .strict();

/**
 * POST /guest/session/location (A-213 B15). Either the position the phone
 * reported, used once to compute the distance and then dropped (never stored,
 * logged or audited), or why there is none: the guest refused, or the phone
 * could not tell. A validation failure names fields, never values.
 */
export const guestLocationSchema = z.union([
  z
    .object({
      latitude: coordinateSchema(90),
      longitude: coordinateSchema(180),
      /** The phone's own accuracy, metres (the Geolocation API's `accuracy`). */
      accuracy: z
        .number(typeError('must_be_number'))
        .min(0, 'must_not_be_negative')
        .max(1_000_000, 'too_large'),
    })
    .strict(),
  z.object({ outcome: z.enum(['REFUSED', 'UNAVAILABLE']) }).strict(),
]);

export type GuestLocationInput = z.infer<typeof guestLocationSchema>;
export type CreateTableInput = z.infer<typeof createTableSchema>;
export type UpdateTableInput = z.infer<typeof updateTableSchema>;
export type CreateTablesBatchInput = z.infer<typeof createTablesBatchSchema>;
export type RotateQrInput = z.infer<typeof rotateQrSchema>;
export type CreateGuestSessionInput = z.infer<typeof createGuestSessionSchema>;
