import { VENUE_FEATURES, VENUE_TYPES } from '@tableflow/shared';
import { ACCEPTANCE_MODES } from '@tableflow/types';
import { z } from 'zod';
import {
  emailSchema,
  oibSchema,
  singleLineText,
  timeZoneSchema,
  typeError,
  uuidSchema,
} from './primitives.ts';

/** Limits mirror the CHECK constraints on `venues`. */
export const VENUE_LIMITS = {
  businessDayCutoffMinutes: { min: 0, max: 1439, default: 300 },
  guestSessionTtlMinutes: { min: 15, max: 1440, default: 180 },
  unacknowledgedAlertSeconds: { min: 10, max: 3600, default: 60 },
} as const;

function bounded(limits: { readonly min: number; readonly max: number }) {
  return z
    .number(typeError('must_be_integer'))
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
    /** Off: no QR order is accepted anywhere in the venue (operational fallback). */
    orderingEnabled: z.boolean(typeError('must_be_boolean')),
  })
  .strict();

/** Legal identity. Only an OWNER may change it (`venue.update_legal`). */
export const venueLegalSchema = z
  .object({
    legalName: singleLineText(1, 200).nullable(),
    oib: oibSchema.nullable(),
  })
  .strict();

/**
 * PATCH /venues/:venueId. Any subset of the settings and legal fields, at
 * least one. Whether the caller may touch the legal fields is decided by the
 * service (`venue.update_legal`), not here.
 */
export const updateVenueSchema = venueSettingsSchema
  .partial()
  .extend(venueLegalSchema.partial().shape)
  .strict()
  .refine(
    // A key that is present but undefined (not reachable from JSON) is not a change.
    (value) => (Object.values(value) as unknown[]).some((entry) => entry !== undefined),
    'nothing_to_update',
  );

export const VENUE_LEGAL_FIELDS = ['legalName', 'oib'] as const;

/** POST /platform/venues. Creates the venue and invites its first owner. */
export const createVenueSchema = z
  .object({
    name: singleLineText(1, 120),
    ownerEmail: emailSchema,
    legalName: singleLineText(1, 200).optional(),
    oib: oibSchema.optional(),
    address: singleLineText(1, 200).optional(),
    city: singleLineText(1, 100).optional(),
    postalCode: singleLineText(1, 16).optional(),
    contactEmail: emailSchema.optional(),
    contactPhone: singleLineText(3, 32).optional(),
    /**
     * Chosen by the wizard once (A-190): sending the same venue again, after a
     * lost answer or a second click, makes no second venue and no second
     * pending invitation.
     */
    id: uuidSchema.optional(),
    /** Mail the owner's invitation too, when the e-mail is set up (A-189). */
    sendEmail: z.boolean().optional(),
    /** The venue's type (A-205): its profile is applied once. A café when absent. */
    venueType: z.enum(VENUE_TYPES).optional(),
  })
  .strict();

/** A feature in a path (A-205): one of VENUE_FEATURES. */
export const venueFeatureParamSchema = z.enum(VENUE_FEATURES);

/** PUT /venues/:venueId/features/:feature, the platform only (A-205). */
export const setVenueFeatureSchema = z
  .object({ enabled: z.boolean(typeError('must_be_boolean')) })
  .strict();
export type SetVenueFeatureInput = z.infer<typeof setVenueFeatureSchema>;

/**
 * PUT /venues/:venueId/type, the platform only (A-205). The type alone changes
 * its name and texts; `applyProfile` also makes the features the new type's
 * profile, under the same rules as turning each one on or off.
 */
export const setVenueTypeSchema = z
  .object({
    venueType: z.enum(VENUE_TYPES),
    applyProfile: z.boolean(typeError('must_be_boolean')).default(false),
  })
  .strict();
export type SetVenueTypeInput = z.infer<typeof setVenueTypeSchema>;

/** Copying another venue's menu into this one (A-190). */
export const copyMenuSchema = z
  .object({
    fromVenueId: uuidSchema,
    /** Without prices every price is 0 and every product starts hidden. */
    withPrices: z.boolean(),
    /** Images are copied as new files of this venue. */
    withImages: z.boolean(),
  })
  .strict();
export type CopyMenuInput = z.infer<typeof copyMenuSchema>;

/** GET /platform/venues. Offset paging: a small, administrator-only list. */
export const platformVenuesQuerySchema = z
  .object({
    limit: z.coerce
      .number()
      .int('must_be_integer')
      .min(1, 'too_small')
      .max(100, 'too_large')
      .default(50),
    offset: z.coerce
      .number()
      .int('must_be_integer')
      .min(0, 'too_small')
      .max(1_000_000, 'too_large')
      .default(0),
    /** A part of the venue's name, any case (A-188). */
    q: z.string().trim().max(80, 'too_long').optional(),
  })
  .strict();

export type UpdateVenueInput = z.infer<typeof updateVenueSchema>;
export type CreateVenueInput = z.infer<typeof createVenueSchema>;
export type PlatformVenuesQuery = z.infer<typeof platformVenuesQuerySchema>;
export type VenueSettings = z.infer<typeof venueSettingsSchema>;
export type VenueLegal = z.infer<typeof venueLegalSchema>;
