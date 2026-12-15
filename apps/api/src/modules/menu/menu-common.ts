import type { Prisma, TransactionClient } from '@tableflow/database';
import type { I18nText } from '@tableflow/types';
import { AppError } from '../../common/errors/app-error.ts';
import { apiPath } from '../../common/http/api-paths.ts';
import { appendOutboxEvent } from '../../infra/outbox/outbox.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import {
  type VenueActor,
  actorTypeOf,
  assertActorStillPermitted,
} from '../../common/security/staff-access.ts';

/**
 * Shared by the menu services.
 *
 * CONCURRENCY. Every change of a venue's menu runs under the EXCLUSIVE venue
 * lock (`lockMenu`). Menu edits are rare, short and made by a handful of
 * people, so serialising them per venue costs nothing and removes a whole class
 * of races at once: a product created in a category that is being deleted, a
 * modifier group attached while it is being removed, two editors both passing
 * a "how many are there" limit. Reads never take the lock.
 *
 * LOCK ORDER (everywhere): the venue row first, then anything else.
 */
export async function lockMenu(
  tx: TransactionClient,
  principal: VenueActor,
  permission: 'menu.write' | 'menu.availability' | 'menu.price' | 'menu.base_price' = 'menu.write',
): Promise<void> {
  await assertActorStillPermitted(tx, principal, permission, 'exclusive');
}

/**
 * Tells the boards and every guest of the venue that the guest's menu changed
 * (A-214, 5): `menu.changed` with the product's or modifier's id and new
 * version, nothing else. Guests read the menu again (an ETag answers 304 when
 * nothing they see changed); a basket shows the new price at once, and the
 * server still refuses an order sent with an old one (PRICE_CHANGED).
 */
export async function announceMenuChanged(
  tx: TransactionClient,
  venueId: string,
  aggregate: {
    readonly type: 'product' | 'modifier';
    readonly id: string;
    readonly version: number;
  },
  now: Date,
): Promise<void> {
  await appendOutboxEvent(tx, {
    venueId,
    type: 'menu.changed',
    aggregateType: aggregate.type,
    aggregateId: aggregate.id,
    payload: { version: aggregate.version },
    createdAt: now,
  });
}

export function context(principal: VenueActor) {
  return { venueId: principal.venueId, userId: principal.userId };
}

/** The fields every audit entry of a change carries: STAFF, or PLATFORM (A-188). */
export function staffAudit(principal: VenueActor, meta: RequestMeta) {
  return {
    venueId: principal.venueId,
    actorType: actorTypeOf(principal),
    actorUserId: principal.userId,
    meta,
  };
}

/**
 * A request body that names something that does not exist (any more) in this
 * venue. Answered like any other invalid field, with the path of the field.
 */
export function invalidField(path: string, message: string, cause?: unknown): AppError {
  return new AppError('VALIDATION_FAILED', {
    details: { issues: [{ path, message }] },
    ...(cause === undefined ? {} : { cause }),
  });
}

export function versionConflict(currentVersion: number): AppError {
  return new AppError('VERSION_CONFLICT', { details: { current_version: currentVersion } });
}

export function limitReached(reason: string, limit: number): AppError {
  return new AppError('CONFLICT', { details: { reason, limit } });
}

/** Stored JSONB of a `*_i18n` column, as the shape the CHECK constraint guarantees. */
export function i18n(value: unknown): I18nText {
  return value as I18nText;
}

export function nullableI18n(value: unknown): I18nText | null {
  return value === null || value === undefined ? null : (value as I18nText);
}

/** Order-insensitive equality of two flat JSON objects (translations). */
export function sameI18n(a: I18nText | null, b: I18nText | null): boolean {
  if (a === null || b === null) return a === b;
  const left = Object.entries(a).sort(([x], [y]) => (x < y ? -1 : 1));
  const right = Object.entries(b).sort(([x], [y]) => (x < y ? -1 : 1));
  return JSON.stringify(left) === JSON.stringify(right);
}

export function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * The fields of `input` that are present and differ from `current`. A key that
 * is present but undefined (not reachable from JSON) is not a change.
 */
export function changesOf<T extends object>(
  current: T,
  input: Partial<T>,
  equal: Partial<{ [K in keyof T]: (a: T[K], b: T[K]) => boolean }> = {},
): Partial<T> {
  const changed: Partial<T> = {};
  for (const key of Object.keys(input) as (keyof T)[]) {
    const next = input[key];
    if (next === undefined) continue;
    const same = equal[key] ?? ((a: T[keyof T], b: T[keyof T]) => a === b);
    if (!same(current[key], next)) changed[key] = next;
  }
  return changed;
}

/** The current values of exactly the fields that are about to change (for the audit trail). */
export function pick<T extends object>(source: T, keys: readonly (keyof T)[]): Partial<T> {
  const picked: Partial<T> = {};
  for (const key of keys) picked[key] = source[key];
  return picked;
}

// ---------------------------------------------------------------------------
// Views (what staff see)
// ---------------------------------------------------------------------------

export interface CategoryView {
  readonly id: string;
  readonly name: I18nText;
  readonly sortOrder: number;
  /** Shown to guests at all. An inactive category hides its products too. */
  readonly active: boolean;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ProductView {
  readonly id: string;
  readonly categoryId: string;
  readonly name: I18nText;
  readonly description: I18nText | null;
  readonly imageId: string | null;
  /** Where staff fetch the image (relative to the API origin). */
  readonly imagePath: string | null;
  /** Gross price in minor units (cents) of the venue's currency. */
  readonly priceGross: number;
  /** The price on `basePriceDate` (A-225); both null when the product has none. */
  readonly basePriceGross: number | null;
  /** A calendar day, `YYYY-MM-DD`. */
  readonly basePriceDate: string | null;
  /** Shown in the menu at all. */
  readonly active: boolean;
  /** Can be ordered right now ("sold out" when false). */
  readonly available: boolean;
  readonly sortOrder: number;
  /** The modifier groups this product offers, in display order. */
  readonly modifierGroupIds: readonly string[];
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ModifierView {
  readonly id: string;
  readonly groupId: string;
  readonly name: I18nText;
  /** Added to the unit price, in minor units. */
  readonly priceDeltaGross: number;
  readonly active: boolean;
  readonly available: boolean;
  readonly sortOrder: number;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ModifierGroupView {
  readonly id: string;
  readonly name: I18nText;
  /** How many modifiers a guest must choose at least (0: the group is optional). */
  readonly minSelect: number;
  readonly maxSelect: number;
  readonly sortOrder: number;
  readonly active: boolean;
  readonly modifiers: readonly ModifierView[];
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export const CATEGORY_SELECT = {
  id: true,
  nameI18n: true,
  sortOrder: true,
  active: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CategorySelect;

export interface CategoryRow {
  readonly id: string;
  readonly nameI18n: unknown;
  readonly sortOrder: number;
  readonly active: boolean;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export function toCategoryView(row: CategoryRow): CategoryView {
  return {
    id: row.id,
    name: i18n(row.nameI18n),
    sortOrder: row.sortOrder,
    active: row.active,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Live attachments only, in display order. */
const PRODUCT_GROUPS = {
  where: { deletedAt: null, modifierGroup: { deletedAt: null } },
  select: { modifierGroupId: true },
  orderBy: [{ sortOrder: 'asc' }, { modifierGroupId: 'asc' }],
} satisfies Prisma.Product$modifierGroupsArgs;

export const PRODUCT_SELECT = {
  id: true,
  categoryId: true,
  nameI18n: true,
  descriptionI18n: true,
  imageId: true,
  priceGross: true,
  basePriceGross: true,
  basePriceDate: true,
  active: true,
  available: true,
  sortOrder: true,
  version: true,
  createdAt: true,
  updatedAt: true,
  modifierGroups: PRODUCT_GROUPS,
} satisfies Prisma.ProductSelect;

export interface ProductRow {
  readonly id: string;
  readonly categoryId: string;
  readonly nameI18n: unknown;
  readonly descriptionI18n: unknown;
  readonly imageId: string | null;
  readonly priceGross: number;
  readonly basePriceGross: number | null;
  readonly basePriceDate: Date | null;
  readonly active: boolean;
  readonly available: boolean;
  readonly sortOrder: number;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly modifierGroups: readonly { readonly modifierGroupId: string }[];
}

export function staffImagePath(venueId: string, imageId: string): string {
  return apiPath(`/venues/${venueId}/media/${imageId}/content`);
}

export function toProductView(venueId: string, row: ProductRow): ProductView {
  return {
    id: row.id,
    categoryId: row.categoryId,
    name: i18n(row.nameI18n),
    description: nullableI18n(row.descriptionI18n),
    imageId: row.imageId,
    imagePath: row.imageId === null ? null : staffImagePath(venueId, row.imageId),
    priceGross: row.priceGross,
    basePriceGross: row.basePriceGross,
    basePriceDate: row.basePriceDate?.toISOString().slice(0, 10) ?? null,
    active: row.active,
    available: row.available,
    sortOrder: row.sortOrder,
    modifierGroupIds: row.modifierGroups.map((link) => link.modifierGroupId),
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export const MODIFIER_SELECT = {
  id: true,
  groupId: true,
  nameI18n: true,
  priceDeltaGross: true,
  active: true,
  available: true,
  sortOrder: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ModifierSelect;

export interface ModifierRow {
  readonly id: string;
  readonly groupId: string;
  readonly nameI18n: unknown;
  readonly priceDeltaGross: number;
  readonly active: boolean;
  readonly available: boolean;
  readonly sortOrder: number;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export function toModifierView(row: ModifierRow): ModifierView {
  return {
    id: row.id,
    groupId: row.groupId,
    name: i18n(row.nameI18n),
    priceDeltaGross: row.priceDeltaGross,
    active: row.active,
    available: row.available,
    sortOrder: row.sortOrder,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export const GROUP_SELECT = {
  id: true,
  nameI18n: true,
  minSelect: true,
  maxSelect: true,
  sortOrder: true,
  active: true,
  version: true,
  createdAt: true,
  updatedAt: true,
  modifiers: {
    where: { deletedAt: null },
    select: MODIFIER_SELECT,
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
  },
} satisfies Prisma.ModifierGroupSelect;

export interface GroupRow {
  readonly id: string;
  readonly nameI18n: unknown;
  readonly minSelect: number;
  readonly maxSelect: number;
  readonly sortOrder: number;
  readonly active: boolean;
  readonly version: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly modifiers: readonly ModifierRow[];
}

export function toGroupView(row: GroupRow): ModifierGroupView {
  return {
    id: row.id,
    name: i18n(row.nameI18n),
    minSelect: row.minSelect,
    maxSelect: row.maxSelect,
    sortOrder: row.sortOrder,
    active: row.active,
    modifiers: row.modifiers.map(toModifierView),
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Display order of everything in the menu: the venue's own order, then creation order. */
export const DISPLAY_ORDER = [{ sortOrder: 'asc' }, { id: 'asc' }] as const;
