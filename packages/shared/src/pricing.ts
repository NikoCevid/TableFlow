import type { I18nText } from '@tableflow/types';
import { isGroupInEffect, isProductOrderable, isSelectionValid } from './menu.ts';
import { MONEY_MAX_MINOR_UNITS, PRICE_MAX_MINOR_UNITS } from './money.ts';

/**
 * Server-side pricing of a guest's order.
 *
 * The client sends only WHAT it wants (product ids, quantities, chosen
 * modifiers). Every price comes from the catalogue as it is in the database at
 * the moment of ordering, and the rules of what may be ordered are the same
 * ones the guest menu is built with (`packages/shared/src/menu.ts`).
 *
 * Pure: no I/O, no clock. All amounts are integers in minor units.
 */

export const ORDER_LIMITS = {
  /** Lines in one order. */
  linesPerOrder: 50,
  /** Units of one line (mirrors the CHECK on order_items.quantity). */
  maxQuantity: 99,
  /** Modifiers chosen on one line. */
  modifiersPerLine: 50,
  /** A whole order (mirrors the CHECK on orders.total_gross). */
  maxTotalGross: MONEY_MAX_MINOR_UNITS,
  /** Sum of modifier deltas per unit (mirrors the CHECK on order_items). */
  maxModifiersPerUnitGross: PRICE_MAX_MINOR_UNITS,
} as const;

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export interface CatalogModifier {
  readonly id: string;
  readonly name: I18nText;
  readonly priceDeltaGross: number;
  readonly active: boolean;
  readonly available: boolean;
}

export interface CatalogGroup {
  readonly id: string;
  readonly name: I18nText;
  readonly minSelect: number;
  readonly maxSelect: number;
  readonly active: boolean;
  /** Live (not deleted) modifiers of the group, active or not. */
  readonly modifiers: readonly CatalogModifier[];
}

/** A product as the database has it right now. Absent from the catalogue: deleted or unknown. */
export interface CatalogProduct {
  readonly id: string;
  readonly name: I18nText;
  readonly priceGross: number;
  readonly active: boolean;
  readonly available: boolean;
  /** Its category is active and not deleted (otherwise the guest menu does not show it). */
  readonly categoryVisible: boolean;
  /** The live groups attached to the product, in display order, active or not. */
  readonly groups: readonly CatalogGroup[];
}

export interface RequestedLine {
  readonly productId: string;
  readonly quantity: number;
  readonly modifierIds: readonly string[];
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export interface PricedModifier {
  readonly modifierId: string;
  readonly name: string;
  /** The name in every language it has (A-216), kept beside `name`. */
  readonly nameI18n: I18nText;
  readonly groupName: string;
  readonly priceDeltaGross: number;
}

export interface PricedLine {
  readonly productId: string;
  /** The name as it is now, kept with the order (the menu can change later). */
  readonly productName: string;
  /** The name in every language it has (A-216), kept beside `productName`. */
  readonly productNameI18n: I18nText;
  readonly unitPriceGross: number;
  readonly quantity: number;
  /** Sum of the modifier deltas, PER UNIT. */
  readonly modifiersTotalGross: number;
  /** (unitPriceGross + modifiersTotalGross) * quantity. */
  readonly lineTotalGross: number;
  readonly modifiers: readonly PricedModifier[];
}

/** Something the guest chose that cannot be ordered right now (the menu changed). */
export interface UnavailableChoice {
  /** Index of the line in the request. */
  readonly line: number;
  readonly productId: string;
  /** Set when it is a modifier that cannot be chosen; absent when it is the product. */
  readonly modifierId?: string;
}

export type InvalidSelectionReason = 'duplicate_modifier' | 'too_few' | 'too_many';

/** A choice that breaks the rules of a group (a client error, not a menu change). */
export interface InvalidSelection {
  readonly line: number;
  readonly groupId: string;
  readonly reason: InvalidSelectionReason;
}

export type PricingResult =
  | { readonly ok: true; readonly lines: readonly PricedLine[]; readonly totalGross: number }
  | {
      readonly ok: false;
      readonly problem: 'unavailable';
      readonly unavailable: readonly UnavailableChoice[];
    }
  | {
      readonly ok: false;
      readonly problem: 'invalid_selection';
      readonly invalid: readonly InvalidSelection[];
    }
  | { readonly ok: false; readonly problem: 'too_large' };

/** The text kept on an order: the Croatian name (mandatory in every name). */
function snapshotName(name: I18nText): string {
  return name.hr;
}

/**
 * Prices the requested lines against the catalogue.
 *
 * Order of judgement:
 *  1. anything not orderable right now -> `unavailable` (all such choices listed,
 *     so the guest can fix the basket in one go);
 *  2. a selection that breaks a group's rules -> `invalid_selection`;
 *  3. amounts beyond what an order may hold -> `too_large`.
 *
 * Rules, the same as the guest menu's:
 *  - the product exists, is active, available, in a visible category, and
 *    every group in effect can still be satisfied (`isProductOrderable`);
 *  - a chosen modifier belongs to a group of that product that is in effect,
 *    and is active and available;
 *  - per group in effect: no modifier twice, and the count is within
 *    [minSelect, maxSelect] (a required group must be chosen from);
 *  - a group that is switched off neither offers nor requires anything.
 */
export function priceOrder(
  catalogue: ReadonlyMap<string, CatalogProduct>,
  requested: readonly RequestedLine[],
): PricingResult {
  const unavailable: UnavailableChoice[] = [];
  const invalid: InvalidSelection[] = [];
  const lines: PricedLine[] = [];

  requested.forEach((line, index) => {
    const product = catalogue.get(line.productId);
    if (
      product === undefined ||
      !product.categoryVisible ||
      !isProductOrderable(product, product.groups)
    ) {
      unavailable.push({ line: index, productId: line.productId });
      return;
    }

    // Where each modifier that can be chosen right now lives.
    const offered = new Map<string, { group: CatalogGroup; modifier: CatalogModifier }>();
    for (const group of product.groups.filter(isGroupInEffect)) {
      for (const modifier of group.modifiers) {
        if (modifier.active && modifier.available) offered.set(modifier.id, { group, modifier });
      }
    }

    let lineUsable = true;
    const chosenByGroup = new Map<string, string[]>();
    for (const modifierId of line.modifierIds) {
      const found = offered.get(modifierId);
      if (found === undefined) {
        unavailable.push({ line: index, productId: line.productId, modifierId });
        lineUsable = false;
        continue;
      }
      const chosen = chosenByGroup.get(found.group.id) ?? [];
      chosen.push(modifierId);
      chosenByGroup.set(found.group.id, chosen);
    }
    if (!lineUsable) return;

    for (const group of product.groups.filter(isGroupInEffect)) {
      const chosen = chosenByGroup.get(group.id) ?? [];
      if (isSelectionValid(group, chosen)) continue;
      const reason: InvalidSelectionReason =
        new Set(chosen).size !== chosen.length
          ? 'duplicate_modifier'
          : chosen.length < group.minSelect
            ? 'too_few'
            : 'too_many';
      invalid.push({ line: index, groupId: group.id, reason });
    }

    // In display order: groups as the product lists them, modifiers as chosen.
    const modifiers: PricedModifier[] = [];
    for (const group of product.groups) {
      for (const modifierId of chosenByGroup.get(group.id) ?? []) {
        const found = offered.get(modifierId);
        if (found === undefined) continue;
        modifiers.push({
          modifierId,
          name: snapshotName(found.modifier.name),
          nameI18n: found.modifier.name,
          groupName: snapshotName(group.name),
          priceDeltaGross: found.modifier.priceDeltaGross,
        });
      }
    }
    // Exact integer arithmetic: every amount here is far below 2^53.
    const modifiersTotalGross = modifiers.reduce((total, m) => total + m.priceDeltaGross, 0);
    lines.push({
      productId: product.id,
      productName: snapshotName(product.name),
      productNameI18n: product.name,
      unitPriceGross: product.priceGross,
      quantity: line.quantity,
      modifiersTotalGross,
      lineTotalGross: (product.priceGross + modifiersTotalGross) * line.quantity,
      modifiers,
    });
  });

  if (unavailable.length > 0) return { ok: false, problem: 'unavailable', unavailable };
  if (invalid.length > 0) return { ok: false, problem: 'invalid_selection', invalid };

  let totalGross = 0;
  for (const line of lines) {
    if (
      !Number.isSafeInteger(line.lineTotalGross) ||
      line.modifiersTotalGross > ORDER_LIMITS.maxModifiersPerUnitGross ||
      line.lineTotalGross > ORDER_LIMITS.maxTotalGross
    ) {
      return { ok: false, problem: 'too_large' };
    }
    totalGross += line.lineTotalGross;
  }
  if (totalGross > ORDER_LIMITS.maxTotalGross) return { ok: false, problem: 'too_large' };
  return { ok: true, lines, totalGross };
}
