/**
 * Domain enumerations. These are the single TypeScript source of truth; the
 * Postgres enums in packages/database must match them exactly (enforced by the
 * schema drift test).
 */

/**
 * Staff roles inside one venue (A-213: only these two; MANAGER and KITCHEN were
 * removed). GUEST is a principal type, not an RBAC role.
 */
export const ROLES = ['OWNER', 'WAITER'] as const;
export type Role = (typeof ROLES)[number];

/** LOCKED: the published layout is fixed. UNLOCKED: a draft is being edited (A-183). */
export const FLOOR_PLAN_STATES = ['LOCKED', 'UNLOCKED'] as const;
export type FloorPlanState = (typeof FLOOR_PLAN_STATES)[number];

export const FLOOR_PLAN_REVISION_KINDS = ['DRAFT', 'PUBLISHED'] as const;
export type FloorPlanRevisionKind = (typeof FLOOR_PLAN_REVISION_KINDS)[number];

export const MEMBER_STATUSES = ['ACTIVE', 'DISABLED'] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

export const USER_STATUSES = ['ACTIVE', 'DISABLED'] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export const VENUE_STATUSES = ['ACTIVE', 'SUSPENDED', 'ARCHIVED'] as const;
export type VenueStatus = (typeof VENUE_STATUSES)[number];

export const ACCEPTANCE_MODES = ['AUTO', 'MANUAL'] as const;
export type AcceptanceMode = (typeof ACCEPTANCE_MODES)[number];

export const QR_STATUSES = ['ACTIVE', 'ROTATED', 'REVOKED'] as const;
export type QrStatus = (typeof QR_STATUSES)[number];

export const GUEST_SESSION_STATUSES = ['ACTIVE', 'EXPIRED', 'REVOKED'] as const;
export type GuestSessionStatus = (typeof GUEST_SESSION_STATUSES)[number];

/**
 * The outcome of a guest session's location check (A-213 B15). Only this is
 * stored, never the guest's position. STAFF_ALLOWED: staff let it through.
 */
export const LOCATION_OUTCOMES = [
  'INSIDE',
  'OUTSIDE',
  'REFUSED',
  'UNAVAILABLE',
  'STAFF_ALLOWED',
] as const;
export type LocationOutcome = (typeof LOCATION_OUTCOMES)[number];

export const MEDIA_STATUSES = ['PENDING', 'READY', 'REJECTED'] as const;
export type MediaStatus = (typeof MEDIA_STATUSES)[number];

/** There is no DRAFT: the cart lives on the client and an order is born PENDING. */
export const ORDER_STATUSES = [
  'PENDING',
  'CONFIRMED',
  'IN_PREPARATION',
  'READY',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/**
 * Why an order was rejected or cancelled, as the GUEST is told it (A-201).
 * Closed: each client translates the code, the server never sends a sentence.
 * The staff's free text (`cancel_reason`) is a separate field guests never see.
 * Mirrored by CHECKs on orders.cancel_reason_code and
 * order_status_history.reason_code. A code may be added, never renamed or
 * removed (old orders keep it).
 */
export const CANCEL_REASON_CODES = [
  'SOLD_OUT',
  'NOT_SERVING_NOW',
  'DUPLICATE',
  'ASK_STAFF',
  'OTHER',
  /** A-212 D: also ends the guest session that sent the order. */
  'NOBODY_AT_TABLE',
] as const;
export type CancelReasonCode = (typeof CANCEL_REASON_CODES)[number];

/** Codes that tell the guest nothing, so staff must write why (A-201). */
export const CANCEL_REASON_CODES_NEEDING_TEXT: readonly CancelReasonCode[] = ['OTHER'];

/**
 * Why the notes of an order were removed (A-201 part 4): the retention period
 * ran out, or the guest asked (through staff). A code, never free text.
 */
export const NOTE_REDACTION_REASONS = ['RETENTION', 'GUEST_REQUEST'] as const;
export type NoteRedactionReason = (typeof NOTE_REDACTION_REASONS)[number];

/** Who performed an action (status history, audit log). */
export const ACTOR_TYPES = ['STAFF', 'GUEST', 'SYSTEM', 'PLATFORM'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

export const MFA_FACTOR_TYPES = ['TOTP'] as const;
export type MfaFactorType = (typeof MFA_FACTOR_TYPES)[number];

/** MFA state of a staff session. Decided by the server on live data, on every request. */
export const MFA_STATES = [
  'NOT_REQUIRED',
  'VERIFIED',
  'VERIFICATION_REQUIRED',
  'ENROLLMENT_REQUIRED',
] as const;
export type MfaState = (typeof MFA_STATES)[number];

/** Languages the i18n JSONB columns may carry. `hr` is mandatory, the rest optional. */
export const SUPPORTED_LOCALES = ['hr', 'en', 'de', 'it'] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'hr';

/** Languages the interface and the e-mails exist in (A-216); the menu's texts may carry more. */
export const UI_LOCALES = ['hr', 'en'] as const satisfies readonly Locale[];
export type UiLocale = (typeof UI_LOCALES)[number];
export const isUiLocale = (value: unknown): value is UiLocale =>
  (UI_LOCALES as readonly unknown[]).includes(value);

/** Translated text as stored in `*_i18n` JSONB columns. */
export type I18nText = { readonly hr: string } & Readonly<
  Partial<Record<Exclude<Locale, 'hr'>, string>>
>;

/** Currencies the money module can represent (ISO 4217, with minor-unit exponent). */
export const SUPPORTED_CURRENCIES = ['EUR'] as const;
export type Currency = (typeof SUPPORTED_CURRENCIES)[number];
export const DEFAULT_CURRENCY: Currency = 'EUR';
