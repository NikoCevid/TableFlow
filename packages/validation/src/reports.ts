import { AUDIT_SCOPES } from '@tableflow/shared';
import { ACTOR_TYPES, ROLES } from '@tableflow/types';
import { z } from 'zod';
import { calendarDateSchema, cursorPaginationSchema, uuidSchema } from './primitives.ts';

/**
 * Analytics and the audit log (phase 9): queries and answers.
 *
 * Analytics amounts are informative sums of order totals in minor units. They
 * are not receipts, not payments and not turnover for tax purposes.
 */

/** The longest period one analytics request may cover (days, inclusive). */
export const ANALYTICS_MAX_DAYS = 92;

/** How many products the analytics answer lists. */
export const ANALYTICS_TOP_PRODUCTS = 10;

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** GET /venues/:venueId/analytics: business dates, both inclusive. */
export const analyticsQuerySchema = z
  .object({ from: calendarDateSchema, to: calendarDateSchema })
  .strict()
  .refine((value) => value.from <= value.to, { message: 'from_after_to', path: ['from'] })
  .refine((value) => daysBetween(value.from, value.to) < ANALYTICS_MAX_DAYS, {
    message: 'range_too_long',
    path: ['to'],
  });

/** An audit action, or the part before the dot to match a whole family (`product`). */
const auditAction = z
  .string()
  .max(64, 'too_long')
  .regex(/^[a-z][a-z_]*(\.[a-z][a-z_]*)?$/, 'invalid');

/** GET /venues/:venueId/audit: newest first; dates are local days of the venue. */
export const auditQuerySchema = cursorPaginationSchema
  .extend({
    action: auditAction.optional(),
    entityType: z
      .string()
      .max(64, 'too_long')
      .regex(/^[a-z][a-z_]*$/, 'invalid')
      .optional(),
    from: calendarDateSchema.optional(),
    to: calendarDateSchema.optional(),
    /** A-223, 5: `important` keeps the entries of IMPORTANT_AUDIT_ACTIONS; absent or `all`: every one. */
    scope: z.enum(AUDIT_SCOPES).optional(),
  })
  .strict()
  .refine((value) => value.from === undefined || value.to === undefined || value.from <= value.to, {
    message: 'from_after_to',
    path: ['from'],
  });

const isoDateTime = z.iso.datetime();
/** Any canonical UUID (the application issues v7; the seed and tests other versions). */
const uuid = uuidSchema;
const count = z.number().int().nonnegative();
const amount = z.number().int().nonnegative();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const analyticsViewSchema = z
  .object({
    from: date,
    to: date,
    currency: z.string(),
    /** Every order placed in the period. */
    ordersPlaced: count,
    ordersCancelled: count,
    ordersDelivered: count,
    /** Orders the venue accepted: confirmed, or further along (A-181). */
    ordersAccepted: count,
    /** Sum of the accepted orders (informative). */
    totalGross: amount,
    /** totalGross / accepted orders, rounded half up; null without such orders. */
    averageGross: amount.nullable(),
    /** By quantity, then by amount; at most ANALYTICS_TOP_PRODUCTS. */
    topProducts: z.array(
      z.object({ productId: uuid, name: z.string(), quantity: count, totalGross: amount }).strict(),
    ),
    /** Orders placed per local hour (venue time zone), all 24 hours. */
    hours: z.array(z.object({ hour: z.number().int().min(0).max(23), orders: count }).strict()),
    /** Every business day of the period, also the empty ones. */
    days: z.array(
      z
        .object({
          businessDate: date,
          ordersPlaced: count,
          ordersCancelled: count,
          totalGross: amount,
        })
        .strict(),
    ),
    /** When the newest figures of the period were computed (null: none yet). */
    computedAt: isoDateTime.nullable(),
    /** Some day of the period changed and is not computed yet (figures follow shortly). */
    pending: z.boolean(),
  })
  .strict();

export const auditEntrySchema = z
  .object({
    id: uuid,
    createdAt: isoDateTime,
    action: z.string(),
    entityType: z.string(),
    entityId: uuid.nullable(),
    actorType: z.enum(ACTOR_TYPES),
    /**
     * The staff member (null for guests, the system, or a user no longer
     * visible), with their roles in the venue now (A-223, 5: "Ivana (vlasnik)";
     * empty for the platform and a former member).
     */
    actor: z
      .object({ id: uuid, name: z.string(), roles: z.array(z.enum(ROLES)) })
      .strict()
      .nullable(),
    /**
     * A-223, 5: the member an entry about a member is about, by their name now
     * (read when the log is read, never copied into the entry); null for any
     * other entry, or a member no longer visible.
     */
    target: z.object({ name: z.string() }).strict().nullable(),
    before: z.unknown(),
    after: z.unknown(),
    requestId: z.string().nullable(),
  })
  .strict();

export const auditPageSchema = z
  .object({ items: z.array(auditEntrySchema), nextCursor: uuid.nullable() })
  .strict();

export type AnalyticsQuery = z.infer<typeof analyticsQuerySchema>;
export type AuditQuery = z.infer<typeof auditQuerySchema>;
export type AnalyticsView = z.infer<typeof analyticsViewSchema>;
export type AuditEntry = z.infer<typeof auditEntrySchema>;
export type AuditPage = z.infer<typeof auditPageSchema>;
