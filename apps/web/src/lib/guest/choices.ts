import { isSelectionValid } from '@tableflow/shared';
import type { Locale } from '@tableflow/types';
import type { GuestMenu, GuestModifierGroup, GuestProduct } from '../api.ts';
import { type Cart, EMPTY_CART } from './cart.ts';
import { priceCart } from './pricing.ts';
import { localized } from './text.ts';

/**
 * A guest's choice of modifiers for one product, by group id (A-215). The
 * rules are the server's (`isSelectionValid`, `priceOrder`): the list, the
 * sheet and the order agree on what a valid choice is and what it costs.
 */
export type Choices = Readonly<Record<string, readonly string[]>>;

/**
 * What is chosen before the guest touches anything: nothing. An optional
 * group thereby starts at "Bez" (no extra), so "Dodaj" adds the plain drink
 * at once; a required group starts empty and must be answered: the list
 * never chooses a paid extra on the guest's behalf.
 */
export function defaultChoices(groups: readonly GuestModifierGroup[]): Choices {
  return Object.fromEntries(groups.map((group) => [group.id, []]));
}

/** A group with exactly one answer is a radio group; any other is a set of checkboxes. */
export const isSingleChoice = (group: GuestModifierGroup) => group.maxSelect === 1;

/**
 * The group's selection after the guest touches `modifierId`. One answer:
 * the option replaces the previous one. Several: it is added (while there
 * is room under maxSelect) or taken away. A modifier that cannot be chosen
 * right now changes nothing.
 */
export function toggleChoice(
  group: GuestModifierGroup,
  selected: readonly string[],
  modifierId: string,
): readonly string[] {
  const modifier = group.modifiers.find((entry) => entry.id === modifierId);
  if (modifier === undefined) return selected;
  if (selected.includes(modifierId)) {
    return isSingleChoice(group) && group.minSelect >= 1
      ? selected
      : selected.filter((id) => id !== modifierId);
  }
  if (!modifier.available) return selected;
  if (isSingleChoice(group)) return [modifierId];
  if (selected.length >= group.maxSelect) return selected;
  return [...selected, modifierId];
}

/**
 * The choice as the menu stands now: options that went sold out or away
 * since they were ticked are no longer chosen (a live menu change, A-214).
 */
export function currentChoices(product: GuestProduct, choices: Choices): Choices {
  return Object.fromEntries(
    product.modifierGroups.map((group) => {
      const offered = new Set(
        group.modifiers.filter((modifier) => modifier.available).map((modifier) => modifier.id),
      );
      return [group.id, (choices[group.id] ?? []).filter((id) => offered.has(id))];
    }),
  );
}

/** Groups whose selection the server would refuse (too few or too many), in menu order. */
export function invalidGroups(product: GuestProduct, choices: Choices): readonly string[] {
  return product.modifierGroups
    .filter((group) => !isSelectionValid(group, choices[group.id] ?? []))
    .map((group) => group.id);
}

/** Every chosen modifier id, in the menu's group order. */
export const chosenIds = (product: GuestProduct, choices: Choices): readonly string[] =>
  product.modifierGroups.flatMap((group) => choices[group.id] ?? []);

/**
 * What "Dodaj" adds, priced by the shared rules against the live menu: the
 * gross total of `quantity` of the product with the choice, or null while the
 * choice is not one the server would take.
 */
export function choiceTotal(
  menu: GuestMenu,
  product: GuestProduct,
  choices: Choices,
  quantity = 1,
): number | null {
  if (invalidGroups(product, choices).length > 0) return null;
  const priced = priceCart(menu, {
    ...EMPTY_CART,
    lines: [
      {
        key: 'x',
        productId: product.id,
        modifierIds: chosenIds(product, choices),
        quantity,
        note: '',
      },
    ],
  });
  return priced.ok ? priced.totalGross : null;
}

/** "Zobeno mlijeko" → "zobeno mlijeko", for "Dodano: Macchiato (zobeno mlijeko)". */
const lowerFirst = (text: string, locale: Locale) =>
  text.slice(0, 1).toLocaleLowerCase(locale) + text.slice(1);

/**
 * The product as the confirmation names it: "Macchiato", or "Macchiato
 * (zobeno mlijeko, šećer)" when extras were chosen.
 */
export function describeChoice(
  product: GuestProduct,
  modifierIds: readonly string[],
  locale: Locale,
): string {
  const name = localized(product.name, locale);
  const extras = product.modifierGroups
    .flatMap((group) => group.modifiers)
    .filter((modifier) => modifierIds.includes(modifier.id))
    .map((modifier) => lowerFirst(localized(modifier.name, locale), locale));
  return extras.length === 0 ? name : `${name} (${extras.join(', ')})`;
}

/** Whether a product goes straight into the basket from the list: it asks nothing. */
export const addsDirectly = (product: GuestProduct) => product.modifierGroups.length === 0;

/** How many of the product the basket holds, over all its lines (any choice, any note). */
export function countInCart(cart: Cart, productId: string): number {
  return cart.lines
    .filter((line) => line.productId === productId)
    .reduce((total, line) => total + line.quantity, 0);
}

/**
 * The line that "−" on the list takes one from, for a product without
 * modifiers: the line without a note if there is one (the list adds there),
 * otherwise the newest line of the product.
 */
export function lineToDecrease(cart: Cart, productId: string): Cart['lines'][number] | undefined {
  const lines = cart.lines.filter((line) => line.productId === productId);
  return lines.find((line) => line.note.trim() === '') ?? lines.at(-1);
}
