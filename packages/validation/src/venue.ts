import { ACCEPTANCE_MODES } from '@tableflow/types';
import { z } from 'zod';
import {
  calendarDateSchema,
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
  /** A guest session also ends after this long without activity (A-212 D). */
  guestSessionIdleMinutes: { min: 10, max: 180, default: 10 },
  unacknowledgedAlertSeconds: { min: 10, max: 3600, default: 60 },
  /** Metres that count as "in the café" for the location check (A-213 B15). */
  locationRadiusM: { min: 50, max: 1000, default: 150 },
} as const;

/** A coordinate in degrees within `limit` either way (zod numbers are finite). */
export function coordinateSchema(limit: number) {
  return z.number(typeError('must_be_number')).min(-limit, 'too_small').max(limit, 'too_large');
}

function bounded(limits: { readonly min: number; readonly max: number }) {
  return z
    .number(typeError('must_be_integer'))
    .int('must_be_integer')
    .min(limits.min, 'too_small')
    .max(limits.max, 'too_large');
}

/** The venue's settings (`venue.update`: the platform's only, A-213). */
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
    guestSessionIdleMinutes: bounded(VENUE_LIMITS.guestSessionIdleMinutes),
    unacknowledgedAlertSeconds: bounded(VENUE_LIMITS.unacknowledgedAlertSeconds),
    /**
     * A-213 B15: guests must be in the café to order. Off by default; on, it
     * needs the venue's position (checked against the stored values by the
     * service and a CHECK). The venue's own position, never a guest's.
     */
    locationCheck: z.boolean(typeError('must_be_boolean')),
    latitude: coordinateSchema(90).nullable(),
    longitude: coordinateSchema(180).nullable(),
    locationRadiusM: bounded(VENUE_LIMITS.locationRadiusM),
  })
  .strict();

/**
 * PUT /venues/:venueId/ordering (A-213): off, no QR order is accepted anywhere
 * in the venue (the operational fallback, A-172). The owner and the waiters;
 * no longer part of the settings, and never the platform's.
 */
export const venueOrderingSchema = z
  .object({ orderingEnabled: z.boolean(typeError('must_be_boolean')) })
  .strict();
export type VenueOrderingInput = z.infer<typeof venueOrderingSchema>;

/**
 * PUT /venues/:venueId/base-price-date (the owner and the platform, A-225): the
 * reference date of the venue's base prices, nothing else. It rewrites no
 * product's base price. A date after today is refused by the service.
 */
export const venueBasePriceDateSchema = z
  .object({ basePriceReferenceDate: calendarDateSchema })
  .strict();
export type VenueBasePriceDateInput = z.infer<typeof venueBasePriceDateSchema>;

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
  })
  .strict();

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
