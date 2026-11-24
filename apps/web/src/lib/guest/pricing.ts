import { type PricingResult, priceOrder } from '@tableflow/shared';
import type { GuestMenu, GuestOrderRequest } from '../api.ts';
import type { Cart } from './cart.ts';
import { toCatalog } from './catalog.ts';

/** The basket priced by the shared rules, against the menu the guest sees. */
export function priceCart(menu: GuestMenu, cart: Cart): PricingResult {
  return priceOrder(
    toCatalog(menu),
    cart.lines.map((line) => ({
      productId: line.productId,
      quantity: line.quantity,
      modifierIds: line.modifierIds,
    })),
  );
}

/**
 * What is sent: ids, quantities and choices only. `expectedTotal` is the
 * total the guest saw and agreed to: a consent check, never a price.
 */
export function orderRequest(cart: Cart, expectedTotal: number): GuestOrderRequest {
  const note = cart.note.trim();
  return {
    items: cart.lines.map((line) => {
      const lineNote = line.note.trim();
      return {
        productId: line.productId,
        quantity: line.quantity,
        modifierIds: [...line.modifierIds],
        ...(lineNote === '' ? {} : { note: lineNote }),
      };
    }),
    ...(note === '' ? {} : { guestNote: note }),
    expectedTotal,
  };
}
