import type { CatalogProduct } from '@tableflow/shared';
import type { IconName } from '@tableflow/ui';
import type { GuestMenu, GuestProduct } from '../api.ts';
import { productIcon } from '../product-icon.ts';

/**
 * The guest menu as the shared pricing rules read a catalogue. The guest
 * menu only contains what is on offer (hidden things are absent), so what is
 * here is active; `available` carries "sold out" (and, for a product, "a
 * required choice cannot be made right now").
 *
 * The client prices the basket with the SAME function the server uses
 * (`priceOrder`), for display and for the total the guest agrees to. The
 * server prices the order again and is the only authority.
 */
export function toCatalog(menu: GuestMenu): Map<string, CatalogProduct> {
  const catalogue = new Map<string, CatalogProduct>();
  for (const category of menu.categories) {
    for (const product of category.products) {
      catalogue.set(product.id, {
        id: product.id,
        name: product.name,
        priceGross: product.priceGross,
        active: true,
        available: product.available,
        categoryVisible: true,
        groups: product.modifierGroups.map((group) => ({
          id: group.id,
          name: group.name,
          minSelect: group.minSelect,
          maxSelect: group.maxSelect,
          active: true,
          modifiers: group.modifiers.map((modifier) => ({
            id: modifier.id,
            name: modifier.name,
            priceDeltaGross: modifier.priceDeltaGross,
            active: true,
            available: modifier.available,
          })),
        })),
      });
    }
  }
  return catalogue;
}

export function findProduct(menu: GuestMenu, productId: string): GuestProduct | undefined {
  for (const category of menu.categories) {
    const found = category.products.find((product) => product.id === productId);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** What stands in for a picture the product does not have (A-218). */
export function iconOf(menu: GuestMenu, product: Pick<GuestProduct, 'id' | 'name'>): IconName {
  const category = menu.categories.find(({ products }) =>
    products.some(({ id }) => id === product.id),
  );
  return productIcon(product.name.hr, category?.name.hr);
}
