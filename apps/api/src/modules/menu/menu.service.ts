import { Inject, Injectable } from '@nestjs/common';
import {
  MENU_LIMITS,
  isGroupInEffect,
  isProductOrderable,
  visibleModifiers,
} from '@tableflow/shared';
import type { I18nText } from '@tableflow/types';
import { AppError } from '../../common/errors/app-error.ts';
import { apiPath } from '../../common/http/api-paths.ts';
import type { GuestPrincipal } from '../../common/http/request-context.ts';
import type { VenueActor } from '../../common/security/staff-access.ts';
import { sha256Hex } from '../../common/security/tokens.ts';
import { Db } from '../../infra/db/db.service.ts';
import { toDay } from './base-price.ts';
import {
  CATEGORY_SELECT,
  type CategoryView,
  DISPLAY_ORDER,
  GROUP_SELECT,
  type ModifierGroupView,
  PRODUCT_SELECT,
  type ProductView,
  context,
  i18n,
  nullableI18n,
  toCategoryView,
  toGroupView,
  toProductView,
} from './menu-common.ts';

/** Raise when the guest menu's answer changes shape: phones must not keep the old one. */
const GUEST_MENU_SHAPE = 2;

/** Everything in a venue's menu, including what guests do not see. For staff. */
export interface StaffMenuView {
  /** ISO 4217. Every price in the menu is in minor units of this currency. */
  readonly currency: string;
  /** The venue's reference date of base prices (A-225), `YYYY-MM-DD`. */
  readonly basePriceReferenceDate: string;
  readonly categories: readonly CategoryView[];
  readonly products: readonly ProductView[];
  readonly modifierGroups: readonly ModifierGroupView[];
}

export interface GuestModifierView {
  readonly id: string;
  readonly name: I18nText;
  /** Added to the unit price, in minor units. */
  readonly priceDeltaGross: number;
  /** Can be chosen right now. */
  readonly available: boolean;
}

export interface GuestModifierGroupView {
  readonly id: string;
  readonly name: I18nText;
  readonly minSelect: number;
  readonly maxSelect: number;
  readonly modifiers: readonly GuestModifierView[];
}

export interface GuestProductView {
  readonly id: string;
  readonly name: I18nText;
  readonly description: I18nText | null;
  /** Gross price in minor units. Informative: the server prices the order itself. */
  readonly priceGross: number;
  /** The price on `basePriceDate` (A-225), shown beside the price; both null: none. */
  readonly basePriceGross: number | null;
  readonly basePriceDate: string | null;
  /** Where the guest's browser fetches the image (relative to the API origin). */
  readonly imagePath: string | null;
  /** Can be ordered right now. */
  readonly available: boolean;
  readonly modifierGroups: readonly GuestModifierGroupView[];
}

export interface GuestCategoryView {
  readonly id: string;
  readonly name: I18nText;
  readonly products: readonly GuestProductView[];
}

/** The menu as a guest sees it: only what is on offer, in display order. */
export interface GuestMenuView {
  readonly currency: string;
  readonly categories: readonly GuestCategoryView[];
}

export function guestImagePath(imageId: string): string {
  return apiPath(`/guest/media/${imageId}`);
}

/**
 * Reading the whole menu. Both readers use ONE snapshot of the database, so a
 * menu that is being edited is seen either before or after an edit, never as
 * a product that points at a category the same answer does not contain.
 */
@Injectable()
export class MenuService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async staffMenu(principal: VenueActor): Promise<StaffMenuView> {
    const where = { venueId: principal.venueId, deletedAt: null };
    return this.db.snapshot(context(principal), async (tx) => {
      const venue = await tx.venue.findFirst({
        where: { id: principal.venueId },
        select: { currency: true, basePriceReferenceDate: true },
      });
      if (venue === null) throw new AppError('NOT_FOUND');
      const categories = await tx.category.findMany({
        where,
        select: CATEGORY_SELECT,
        orderBy: [...DISPLAY_ORDER],
        take: MENU_LIMITS.categoriesPerVenue,
      });
      const products = await tx.product.findMany({
        where,
        select: PRODUCT_SELECT,
        orderBy: [...DISPLAY_ORDER],
        take: MENU_LIMITS.productsPerVenue,
      });
      const groups = await tx.modifierGroup.findMany({
        where,
        select: GROUP_SELECT,
        orderBy: [...DISPLAY_ORDER],
        take: MENU_LIMITS.modifierGroupsPerVenue,
      });
      return {
        currency: venue.currency,
        basePriceReferenceDate: toDay(venue.basePriceReferenceDate),
        categories: categories.map(toCategoryView),
        products: products.map((row) => toProductView(principal.venueId, row)),
        modifierGroups: groups.map(toGroupView),
      };
    });
  }

  /**
   * The menu of the guest's venue. The venue comes from the guest session and
   * from nowhere else.
   *
   * Shown: active categories that have something to show, their active
   * products, and for each product the groups that are in effect and have at
   * least one visible modifier. Hidden things are absent, not flagged: a guest
   * learns nothing about what the venue keeps switched off.
   */
  /**
   * The menu's tag, from one primary-key read: a revalidation that answers 304
   * never assembles the menu (A-184). The venue is in the tag, as a phone can move
   * to another venue with the same version, and so is the shape of the answer, as
   * a deployment can change it with no change of the menu.
   */
  async guestMenuTag(guest: GuestPrincipal): Promise<string> {
    const row = await this.db.run({ venueId: guest.venueId }, (tx) =>
      tx.menuVersion.findUnique({
        where: { venueId: guest.venueId },
        select: { version: true },
      }),
    );
    const version = row?.version ?? 0n;
    const tag = `${String(GUEST_MENU_SHAPE)}:${guest.venueId}:${String(version)}`;
    return `"${sha256Hex(tag).slice(0, 32)}"`;
  }

  async guestMenu(guest: GuestPrincipal): Promise<GuestMenuView> {
    const where = { venueId: guest.venueId, deletedAt: null, active: true };
    return this.db.snapshot({ venueId: guest.venueId }, async (tx) => {
      const venue = await tx.venue.findFirst({
        where: { id: guest.venueId },
        select: { currency: true },
      });
      // The session was valid a moment ago; the venue is no longer readable.
      if (venue === null) throw new AppError('SESSION_EXPIRED');
      const categories = await tx.category.findMany({
        where,
        select: { id: true, nameI18n: true },
        orderBy: [...DISPLAY_ORDER],
        take: MENU_LIMITS.categoriesPerVenue,
      });
      const products = await tx.product.findMany({
        where,
        select: PRODUCT_SELECT,
        orderBy: [...DISPLAY_ORDER],
        take: MENU_LIMITS.productsPerVenue,
      });
      // Inactive groups are read too: whether a group is in effect is decided
      // by the shared rule, in one place.
      const groups = await tx.modifierGroup.findMany({
        where: { venueId: guest.venueId, deletedAt: null },
        select: GROUP_SELECT,
        take: MENU_LIMITS.modifierGroupsPerVenue,
      });
      const groupById = new Map(groups.map((group) => [group.id, group]));

      const productsByCategory = new Map<string, GuestProductView[]>();
      for (const product of products) {
        const offered = product.modifierGroups
          .map((link) => groupById.get(link.modifierGroupId))
          .filter((group) => group !== undefined);
        const view: GuestProductView = {
          id: product.id,
          name: i18n(product.nameI18n),
          description: nullableI18n(product.descriptionI18n),
          priceGross: product.priceGross,
          basePriceGross: product.basePriceGross,
          basePriceDate: product.basePriceDate === null ? null : toDay(product.basePriceDate),
          imagePath: product.imageId === null ? null : guestImagePath(product.imageId),
          available: isProductOrderable(product, offered),
          modifierGroups: offered
            .filter((group) => isGroupInEffect(group) && visibleModifiers(group).length > 0)
            .map((group) => ({
              id: group.id,
              name: i18n(group.nameI18n),
              minSelect: group.minSelect,
              maxSelect: group.maxSelect,
              modifiers: visibleModifiers(group).map((modifier) => ({
                id: modifier.id,
                name: i18n(modifier.nameI18n),
                priceDeltaGross: modifier.priceDeltaGross,
                available: modifier.available,
              })),
            })),
        };
        const list = productsByCategory.get(product.categoryId) ?? [];
        list.push(view);
        productsByCategory.set(product.categoryId, list);
      }

      return {
        currency: venue.currency,
        categories: categories
          .map((category) => ({
            id: category.id,
            name: i18n(category.nameI18n),
            products: productsByCategory.get(category.id) ?? [],
          }))
          .filter((category) => category.products.length > 0),
      };
    });
  }
}
