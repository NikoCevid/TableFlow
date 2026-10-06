import { ACCEPTANCE_MODES } from '@tableflow/types';
import { z } from 'zod';
import { emailSchema, oibSchema, singleLineText, timeZoneSchema } from './primitives.ts';

/** Limits mirror the CHECK constraints on `venues`. */
export const VENUE_LIMITS = {
  businessDayCutoffMinutes: { min: 0, max: 1439, default: 300 },
  guestSessionTtlMinutes: { min: 15, max: 1440, default: 180 },
  unacknowledgedAlertSeconds: { min: 10, max: 3600, default: 60 },
} as const;

function bounded(limits: { readonly min: number; readonly max: number }) {
  return z
    .number({ invalid_type_error: 'must_be_integer' })
    .int('must_be_integer')
    .min(limits.min, 'too_small')
    .max(limits.max, 'too_large');
}

/** Operational settings a MANAGER or OWNER may change (`venue.update`). */
export const venueSettingsSchema = z
  .object({
    name: singleLineText(1, 120),
    address: singleLineText(1, 200).nullable(),
    city: singleLineText(1, 100).nullable(),
    postalCode: singleLineText(1, 16).nullable(),
    contactEmail: emailSchema.nullable(),
    contactPhone: singleLineText(3, 32).nullable(),
    timezone: timeZoneSchema,
    acceptanceMode: z.enum(ACCEPTANCE_MODES),
    businessDayCutoffMinutes: bounded(VENUE_LIMITS.businessDayCutoffMinutes),
    guestSessionTtlMinutes: bounded(VENUE_LIMITS.guestSessionTtlMinutes),
    unacknowledgedAlertSeconds: bounded(VENUE_LIMITS.unacknowledgedAlertSeconds),
  })
  .strict();

/** Legal identity. Only an OWNER may change it (`venue.update_legal`). */
export const venueLegalSchema = z
  .object({
    legalName: singleLineText(1, 200).nullable(),
    oib: oibSchema.nullable(),
  })
  .strict();

export type VenueSettings = z.infer<typeof venueSettingsSchema>;
export type VenueLegal = z.infer<typeof venueLegalSchema>;
