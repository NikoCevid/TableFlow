import type { I18nText } from '@tableflow/types';
import { localized } from './guest/text.ts';

/** What the board's "Ponuda" panel needs of the staff menu. */
interface OfferMenu {
  readonly categories: readonly { readonly id: string; readonly name: I18nText }[];
  readonly products: readonly {
    readonly id: string;
    readonly categoryId: string;
    readonly name: I18nText;
    readonly active: boolean;
    readonly available: boolean;
  }[];
}

export interface OfferProduct {
  readonly id: string;
  readonly name: string;
  readonly available: boolean;
}

export interface OfferSection {
  readonly id: string;
  readonly name: string;
  readonly products: readonly OfferProduct[];
}

/** Lower case and without diacritics: "cevapi" finds "Ćevapi". */
function normalised(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .trim();
}

/**
 * The products on offer by category, in the menu's order, for the board. Hidden
 * products are not on offer, so there is nothing to switch. An empty category is
 * left out, as is any that the search leaves empty.
 */
export function offerSections(menu: OfferMenu, query: string): readonly OfferSection[] {
  const wanted = normalised(query);
  return menu.categories.flatMap((category) => {
    const products = menu.products
      .filter((product) => product.categoryId === category.id && product.active)
      .map((product) => ({
        id: product.id,
        name: localized(product.name, 'hr'),
        available: product.available,
      }))
      .filter((product) => normalised(product.name).includes(wanted));
    return products.length === 0
      ? []
      : [{ id: category.id, name: localized(category.name, 'hr'), products }];
  });
}
