import { PERMISSIONS } from '@tableflow/shared';
import {
  ACCEPTANCE_MODES,
  ACTOR_TYPES,
  DOMAIN_EVENT_TYPES,
  MFA_STATES,
  ORDER_STATUSES,
  ROLES,
  VENUE_STATUSES,
} from '@tableflow/types';
import { z } from 'zod';

/**
 * Response schemas of the routes the web app uses. They document the API
 * (OpenAPI, from which the web app's client types are generated) and are
 * checked against real responses by the API's contract test. Every object is
 * strict: a field the schema does not name is a field the API must not send.
 *
 * Amounts are integers in minor units (cents). An order is NOT a receipt.
 */

const isoDateTime = z.string().datetime();
const uuid = z.string().uuid();
const money = z.number().int();

// ---- auth ------------------------------------------------------------------

export const membershipViewSchema = z
  .object({
    venueId: uuid,
    venueName: z.string(),
    venueStatus: z.enum(VENUE_STATUSES),
    memberId: uuid,
    role: z.enum(ROLES),
    /** For hiding controls only; the server checks every permission again. */
    permissions: z.array(z.enum(PERMISSIONS)),
  })
  .strict();

export const meViewSchema = z
  .object({
    user: z
      .object({
        id: uuid,
        email: z.string(),
        name: z.string(),
        isPlatformAdmin: z.boolean(),
      })
      .strict(),
    mfa: z
      .object({ state: z.enum(MFA_STATES), enrolled: z.boolean(), required: z.boolean() })
      .strict(),
    /** Empty while the second factor is pending. */
    memberships: z.array(membershipViewSchema),
  })
  .strict();

export const mfaEnrollmentSchema = z
  .object({
    /** Base32 secret, shown once (for manual entry). */
    secret: z.string(),
    /** otpauth:// URI for the authenticator app's QR code, shown once. */
    otpauthUri: z.string(),
  })
  .strict();

export const recoveryCodesSchema = z.object({ recoveryCodes: z.array(z.string()) }).strict();

// ---- venues ----------------------------------------------------------------

export const venueViewSchema = z
  .object({
    id: uuid,
    name: z.string(),
    legalName: z.string().nullable(),
    oib: z.string().nullable(),
    address: z.string().nullable(),
    city: z.string().nullable(),
    postalCode: z.string().nullable(),
    country: z.string(),
    timezone: z.string(),
    currency: z.string(),
    contactEmail: z.string().nullable(),
    contactPhone: z.string().nullable(),
    status: z.enum(VENUE_STATUSES),
    acceptanceMode: z.enum(ACCEPTANCE_MODES),
    businessDayCutoffMinutes: z.number().int(),
    guestSessionTtlMinutes: z.number().int(),
    unacknowledgedAlertSeconds: z.number().int(),
    version: z.number().int(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();

// ---- orders ----------------------------------------------------------------

const person = z.object({ id: uuid, name: z.string() }).strict();

export const staffOrderViewSchema = z
  .object({
    id: uuid,
    number: z.number().int(),
    businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    status: z.enum(ORDER_STATUSES),
    version: z.number().int(),
    table: z.object({ id: uuid, number: z.string(), name: z.string().nullable() }).strict(),
    currency: z.string(),
    totalGross: money,
    guestNote: z.string().nullable(),
    cancelReason: z.string().nullable(),
    acknowledgedAt: isoDateTime.nullable(),
    acknowledgedBy: person.nullable(),
    escalatedAt: isoDateTime.nullable(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    items: z.array(
      z
        .object({
          id: uuid,
          productId: uuid,
          productName: z.string(),
          quantity: z.number().int(),
          unitPriceGross: money,
          modifiersTotalGross: money,
          lineTotalGross: money,
          modifiers: z.array(
            z
              .object({
                modifierId: uuid,
                name: z.string(),
                groupName: z.string().nullable(),
                priceDeltaGross: money,
              })
              .strict(),
          ),
        })
        .strict(),
    ),
    /** What the CURRENT user may do now. The server checks again on every change. */
    allowedTransitions: z.array(z.enum(ORDER_STATUSES)),
    history: z
      .array(
        z
          .object({
            fromStatus: z.enum(ORDER_STATUSES).nullable(),
            toStatus: z.enum(ORDER_STATUSES),
            actorType: z.enum(ACTOR_TYPES),
            actor: person.nullable(),
            reason: z.string().nullable(),
            createdAt: isoDateTime,
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

export const orderPageSchema = z
  .object({ items: z.array(staffOrderViewSchema), nextCursor: uuid.nullable() })
  .strict();

export const orderChangeSchema = z
  .object({
    /** False when the order already was where it was asked to go (nothing was written). */
    changed: z.boolean(),
    order: staffOrderViewSchema,
  })
  .strict();

// ---- realtime ----------------------------------------------------------------

export const realtimeEventSchema = z
  .object({
    type: z.enum(DOMAIN_EVENT_TYPES),
    id: uuid,
    version: z.number().int().min(0),
    seq: z.number().int().min(1),
  })
  .strict();

export const eventPageSchema = z
  .object({
    events: z.array(realtimeEventSchema),
    lastSeq: z.number().int().min(0),
    hasMore: z.boolean(),
    reset: z.boolean(),
  })
  .strict();

export type MembershipViewDto = z.infer<typeof membershipViewSchema>;
export type MeViewDto = z.infer<typeof meViewSchema>;
export type VenueViewDto = z.infer<typeof venueViewSchema>;
export type StaffOrderViewDto = z.infer<typeof staffOrderViewSchema>;
export type OrderPageDto = z.infer<typeof orderPageSchema>;
export type OrderChangeDto = z.infer<typeof orderChangeSchema>;
export type EventPageDto = z.infer<typeof eventPageSchema>;
