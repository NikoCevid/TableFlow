import { PERMISSIONS, VENUE_FEATURES, VENUE_TYPES } from '@tableflow/shared';
import {
  ACCEPTANCE_MODES,
  ACTOR_TYPES,
  CANCEL_REASON_CODES,
  DOMAIN_EVENT_TYPES,
  MEDIA_STATUSES,
  MEMBER_STATUSES,
  MFA_STATES,
  NOTE_REDACTION_REASONS,
  ORDER_STATUSES,
  QR_STATUSES,
  ROLES,
  STATIONS,
  SUPPORTED_LOCALES,
  VENUE_STATUSES,
} from '@tableflow/types';
import { z } from 'zod';
import { uuidSchema } from './primitives.ts';

/**
 * Response schemas of the routes the web app uses. They document the API
 * (OpenAPI, from which the web app's client types are generated) and are
 * checked against real responses by the API's contract test. Every object is
 * strict: a field the schema does not name is a field the API must not send.
 *
 * Amounts are integers in minor units (cents). An order is NOT a receipt.
 */

const isoDateTime = z.iso.datetime();
/** Any canonical UUID (the application issues v7; the seed and tests other versions). */
const uuid = uuidSchema;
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
    orderingEnabled: z.boolean(),
    /** A-205: the type names the venue; what it can do is `features`. */
    venueType: z.enum(VENUE_TYPES),
    /** Enabled features, in catalogue order. Planned ones have no effect yet. */
    features: z.array(z.enum(VENUE_FEATURES)),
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
    /** When the notes were removed (A-201 part 4); then guestNote and every line note are null. */
    notesRedactedAt: isoDateTime.nullable(),
    notesRedactionReason: z.enum(NOTE_REDACTION_REASONS).nullable(),
    cancelReason: z.string().nullable(),
    cancelReasonCode: z.enum(CANCEL_REASON_CODES).nullable(),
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
          /** The guest's note on this line; null when none, or removed. */
          note: z.string().nullable(),
          /** Where it is prepared (A-205 phase 2c): on a kitchen order only. */
          station: z.enum(STATIONS).optional(),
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
    /** A-205 phase 2: the flow it was created with; `simple` is A-182. */
    flow: z.enum(['simple', 'kitchen']),
    history: z
      .array(
        z
          .object({
            fromStatus: z.enum(ORDER_STATUSES).nullable(),
            toStatus: z.enum(ORDER_STATUSES),
            actorType: z.enum(ACTOR_TYPES),
            actor: person.nullable(),
            reason: z.string().nullable(),
            reasonCode: z.enum(CANCEL_REASON_CODES).nullable(),
            createdAt: isoDateTime,
            /** A kitchen step taken from the board by an OWNER or MANAGER. */
            outsideKitchen: z.boolean(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

/** POST …/orders/:orderId/notes/redact */
export const orderNotesRedactionSchema = z
  .object({
    /** How many notes this request removed (the order's own counts as one); 0 when none were left. */
    redacted: z.number().int().min(0),
    order: staffOrderViewSchema,
  })
  .strict();

export const orderPageSchema = z
  .object({ items: z.array(staffOrderViewSchema), nextCursor: uuid.nullable() })
  .strict();

/**
 * An order on the kitchen screen (A-205 phase 2d): a kitchen order with only
 * the lines prepared in the kitchen, and when it was accepted.
 */
export const kitchenOrderViewSchema = staffOrderViewSchema
  .extend({ acceptedAt: isoDateTime.nullable() })
  .strict();

/** The kitchen screen's step (A-205 phase 2e): the order as the screen shows it. */
export const kitchenOrderChangeSchema = z
  .object({ changed: z.boolean(), order: kitchenOrderViewSchema })
  .strict();

/** The kitchen screen: every unfinished kitchen order, the oldest acceptance first. */
export const kitchenOrderListSchema = z.object({ items: z.array(kitchenOrderViewSchema) }).strict();

export const orderChangeSchema = z
  .object({
    /** False when the order already was where it was asked to go (nothing was written). */
    changed: z.boolean(),
    order: staffOrderViewSchema,
  })
  .strict();

// ---- guest ------------------------------------------------------------------

/** Translated text as stored (`hr` always, other supported locales optional). */
const i18nText = z
  .object(
    Object.fromEntries(
      SUPPORTED_LOCALES.map((locale) => [
        locale,
        locale === 'hr' ? z.string() : z.string().optional(),
      ]),
    ) as Record<(typeof SUPPORTED_LOCALES)[number], z.ZodString | z.ZodOptional<z.ZodString>>,
  )
  .strict();

export const guestSessionViewSchema = z
  .object({
    venue: z.object({ name: z.string(), currency: z.string() }).strict(),
    table: z.object({ number: z.string(), name: z.string().nullable() }).strict(),
    expiresAt: isoDateTime,
    /** False while a manager has paused ordering on this table. */
    orderingEnabled: z.boolean(),
  })
  .strict();

export const guestMenuSchema = z
  .object({
    currency: z.string(),
    categories: z.array(
      z
        .object({
          id: uuid,
          name: i18nText,
          products: z.array(
            z
              .object({
                id: uuid,
                name: i18nText,
                description: i18nText.nullable(),
                /** Informative: the server prices the order itself. */
                priceGross: money,
                /** Relative to the API origin; fetched with the guest cookie. */
                imagePath: z.string().nullable(),
                /** Can be ordered right now (false: sold out, or a required choice is not possible). */
                available: z.boolean(),
                modifierGroups: z.array(
                  z
                    .object({
                      id: uuid,
                      name: i18nText,
                      minSelect: z.number().int(),
                      maxSelect: z.number().int(),
                      modifiers: z.array(
                        z
                          .object({
                            id: uuid,
                            name: i18nText,
                            priceDeltaGross: money,
                            available: z.boolean(),
                          })
                          .strict(),
                      ),
                    })
                    .strict(),
                ),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict();

/** An order as the guest who placed it sees it. Not a receipt. */
export const guestOrderViewSchema = z
  .object({
    id: uuid,
    number: z.number().int(),
    status: z.enum(ORDER_STATUSES),
    version: z.number().int(),
    currency: z.string(),
    totalGross: money,
    guestNote: z.string().nullable(),
    /** A code the client translates (A-201); never the staff's own text. */
    cancelReasonCode: z.enum(CANCEL_REASON_CODES).nullable(),
    createdAt: isoDateTime,
    items: z.array(
      z
        .object({
          productName: z.string(),
          quantity: z.number().int(),
          unitPriceGross: money,
          modifiersTotalGross: money,
          lineTotalGross: money,
          /** The guest's own note on this line; null when none, or removed. */
          note: z.string().nullable(),
          modifiers: z.array(
            z
              .object({
                name: z.string(),
                groupName: z.string().nullable(),
                priceDeltaGross: money,
              })
              .strict(),
          ),
        })
        .strict(),
    ),
    /** A-205 phase 2: `kitchen` shows the kitchen's steps; `simple` is A-182. */
    flow: z.enum(['simple', 'kitchen']),
  })
  .strict();

export const guestOrderListSchema = z.array(guestOrderViewSchema);

// ---- venue administration -----------------------------------------------------

export const memberViewSchema = z
  .object({
    id: uuid,
    userId: uuid,
    name: z.string(),
    email: z.string(),
    role: z.enum(ROLES),
    status: z.enum(MEMBER_STATUSES),
    createdAt: isoDateTime,
  })
  .strict();

export const memberChangeSchema = z
  .object({ id: uuid, role: z.enum(ROLES), status: z.enum(MEMBER_STATUSES) })
  .strict();

export const invitationViewSchema = z
  .object({
    id: uuid,
    email: z.string(),
    role: z.enum(ROLES),
    createdAt: isoDateTime,
    expiresAt: isoDateTime,
    expired: z.boolean(),
  })
  .strict();

/**
 * What an invitation offers, shown before accepting it: the venue's name, the
 * role and until when. Nothing else about the venue or who sent it.
 */
export const invitationPreviewSchema = z
  .object({ venueName: z.string(), role: z.enum(ROLES), expiresAt: isoDateTime })
  .strict();

/**
 * A link to set a password (A-189): shown ONCE, as text and as a QR code. Its
 * token is in the URL fragment and stored only as a hash.
 */
export const setupLinkSchema = z
  .object({
    url: z.string(),
    expiresAt: isoDateTime,
    /** Also mailed: the platform's e-mail is set up and it was asked for. */
    emailed: z.boolean(),
  })
  .strict();

export const createdInvitationSchema = invitationViewSchema
  .extend({
    /** Only for a platform administrator's invitation; staff invitations are mailed. */
    setupLink: setupLinkSchema.nullable(),
  })
  .strict();

export const tableViewSchema = z
  .object({
    id: uuid,
    number: z.string(),
    name: z.string().nullable(),
    capacity: z.number().int().nullable(),
    area: z.string().nullable(),
    active: z.boolean(),
    orderingEnabled: z.boolean(),
    /** Made on the floor plan editor: inactive until a published plan places it (A-186). */
    awaitingFloorPlan: z.boolean(),
    version: z.number().int(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
    hasActiveQrCode: z.boolean(),
  })
  .strict();

export const qrCodeViewSchema = z
  .object({
    id: uuid,
    /** First characters of the token: tells printed codes apart, useless for scanning. */
    tokenPrefix: z.string(),
    status: z.enum(QR_STATUSES),
    createdAt: isoDateTime,
    rotatedAt: isoDateTime.nullable(),
    graceUntil: isoDateTime.nullable(),
    hasImage: z.boolean(),
  })
  .strict();

/** A code just issued: its URL (with the token) is answered this once. */
export const newQrCodeViewSchema = qrCodeViewSchema.extend({ url: z.string() }).strict();

export const tableQrViewSchema = z
  .object({ active: qrCodeViewSchema.nullable(), inGrace: z.array(qrCodeViewSchema) })
  .strict();

export const createdTableSchema = z
  .object({ table: tableViewSchema, qrCode: newQrCodeViewSchema })
  .strict();

export const mediaViewSchema = z
  .object({
    id: uuid,
    status: z.enum(MEDIA_STATUSES),
    contentType: z.string(),
    sizeBytes: z.number().int(),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
    createdAt: isoDateTime,
    contentPath: z.string().nullable(),
  })
  .strict();

export const mediaPageSchema = z
  .object({ items: z.array(mediaViewSchema), nextCursor: uuid.nullable() })
  .strict();

export const announcedUploadSchema = z
  .object({
    media: mediaViewSchema,
    upload: z
      .object({
        /** `storage`: a pre-signed URL, send WITHOUT credentials. `api`: a path of this API, with the cookie. */
        via: z.enum(['storage', 'api']),
        url: z.string(),
        method: z.literal('PUT'),
        headers: z.record(z.string(), z.string()),
        expiresAt: isoDateTime,
      })
      .strict(),
  })
  .strict();

const audited = { version: z.number().int(), createdAt: isoDateTime, updatedAt: isoDateTime };

export const categoryViewSchema = z
  .object({
    id: uuid,
    name: i18nText,
    sortOrder: z.number().int(),
    active: z.boolean(),
    /** Where its products are prepared (A-205 phase 2c). */
    station: z.enum(STATIONS),
    ...audited,
  })
  .strict();

export const productViewSchema = z
  .object({
    id: uuid,
    categoryId: uuid,
    name: i18nText,
    description: i18nText.nullable(),
    imageId: uuid.nullable(),
    imagePath: z.string().nullable(),
    priceGross: money,
    active: z.boolean(),
    available: z.boolean(),
    sortOrder: z.number().int(),
    modifierGroupIds: z.array(uuid),
    /** Overrides the category's station; null: the category's. */
    station: z.enum(STATIONS).nullable(),
    ...audited,
  })
  .strict();

export const modifierViewSchema = z
  .object({
    id: uuid,
    groupId: uuid,
    name: i18nText,
    priceDeltaGross: money,
    active: z.boolean(),
    available: z.boolean(),
    sortOrder: z.number().int(),
    ...audited,
  })
  .strict();

export const modifierGroupViewSchema = z
  .object({
    id: uuid,
    name: i18nText,
    minSelect: z.number().int(),
    maxSelect: z.number().int(),
    sortOrder: z.number().int(),
    active: z.boolean(),
    modifiers: z.array(modifierViewSchema),
    ...audited,
  })
  .strict();

/** `changed: false`: it already was so, and nothing happened. */
export const productAvailabilityViewSchema = z
  .object({
    changed: z.boolean(),
    id: uuid,
    available: z.boolean(),
    version: z.number().int(),
  })
  .strict();

export const staffMenuSchema = z
  .object({
    currency: z.string(),
    categories: z.array(categoryViewSchema),
    products: z.array(productViewSchema),
    modifierGroups: z.array(modifierGroupViewSchema),
  })
  .strict();

// ---- platform -------------------------------------------------------------------

export const platformVenueSchema = z
  .object({
    id: uuid,
    name: z.string(),
    legalName: z.string().nullable(),
    city: z.string().nullable(),
    status: z.enum(VENUE_STATUSES),
    createdAt: isoDateTime,
    /** Live tables (A-188). */
    tableCount: z.number().int(),
    /** At least one floor plan is published. */
    hasPublishedPlan: z.boolean(),
  })
  .strict();

/**
 * What a venue has for being set up (A-188): counts only, and the last change
 * the platform made. Nothing about orders or guests.
 */
export const venueSetupSchema = z
  .object({
    menu: z
      .object({
        categories: z.number().int(),
        products: z.number().int(),
        soldOut: z.number().int(),
        /** Live products whose price is 0 (A-194): hidden until priced. */
        unpriced: z.number().int(),
        modifierGroups: z.number().int(),
      })
      .strict(),
    tables: z.object({ total: z.number().int(), withCode: z.number().int() }).strict(),
    floorPlans: z
      .object({ total: z.number().int(), published: z.number().int(), drafts: z.number().int() })
      .strict(),
    staff: z
      .object({
        OWNER: z.number().int(),
        MANAGER: z.number().int(),
        WAITER: z.number().int(),
        KITCHEN: z.number().int(),
        pendingInvitations: z.number().int(),
      })
      .strict(),
    lastPlatformChange: z
      .object({
        at: isoDateTime,
        action: z.string(),
        entityType: z.string(),
        /** The administrator's name, as it is now (null: no longer known). */
        actorName: z.string().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export const createdVenueSchema = z
  .object({
    id: uuid,
    name: z.string(),
    ownerInvitation: z.object({ id: uuid, email: z.string(), expiresAt: isoDateTime }).strict(),
    /** The owner's link, shown once (A-189): a new one when the same venue is sent again. */
    setupLink: z.object({ url: z.string(), expiresAt: isoDateTime, emailed: z.boolean() }).strict(),
  })
  .strict();

/** What a menu copy made (A-190): counts only. */
export const menuCopiedSchema = z
  .object({
    categories: z.number().int(),
    products: z.number().int(),
    modifierGroups: z.number().int(),
    modifiers: z.number().int(),
    images: z.number().int(),
    withPrices: z.boolean(),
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
export type OrderNotesRedactionDto = z.infer<typeof orderNotesRedactionSchema>;
export type EventPageDto = z.infer<typeof eventPageSchema>;
export type GuestSessionViewDto = z.infer<typeof guestSessionViewSchema>;
export type GuestMenuDto = z.infer<typeof guestMenuSchema>;
export type GuestOrderViewDto = z.infer<typeof guestOrderViewSchema>;
export type VenueSetupDto = z.infer<typeof venueSetupSchema>;
