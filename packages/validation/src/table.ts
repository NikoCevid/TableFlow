import { MAX_QR_GRACE_MINUTES } from '@tableflow/shared';
import { z } from 'zod';
import { opaqueTokenSchema, singleLineText } from './primitives.ts';

/** Limits mirror the CHECK constraints on `tables`. */
export const TABLE_LIMITS = {
  number: { min: 1, max: 16 },
  name: { min: 1, max: 80 },
  area: { min: 1, max: 80 },
  capacity: { min: 1, max: 1000 },
} as const;

const capacity = z
  .number({ invalid_type_error: 'must_be_integer' })
  .int('must_be_integer')
  .min(TABLE_LIMITS.capacity.min, 'too_small')
  .max(TABLE_LIMITS.capacity.max, 'too_large');

const flag = z.boolean({ invalid_type_error: 'must_be_boolean' });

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

/** PATCH /venues/:venueId/tables/:tableId. Any subset, at least one field. Needs If-Match. */
export const updateTableSchema = z
  .object(tableFields)
  .partial()
  .strict()
  .refine(
    // A key that is present but undefined (not reachable from JSON) is not a change.
    (value) => (Object.values(value) as unknown[]).some((entry) => entry !== undefined),
    'nothing_to_update',
  );

/**
 * POST /venues/:venueId/tables/:tableId/qr/rotate.
 * `graceMinutes` keeps the OLD code working for that long (0 = it stops working at once).
 */
export const rotateQrSchema = z
  .object({
    graceMinutes: z
      .number({ invalid_type_error: 'must_be_integer' })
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

export type CreateTableInput = z.infer<typeof createTableSchema>;
export type UpdateTableInput = z.infer<typeof updateTableSchema>;
export type RotateQrInput = z.infer<typeof rotateQrSchema>;
export type CreateGuestSessionInput = z.infer<typeof createGuestSessionSchema>;
