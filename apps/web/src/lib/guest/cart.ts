import { ORDER_LIMITS } from '@tableflow/shared';

/**
 * The basket lives in the browser only (the server knows nothing until the
 * order is sent). A line is a product with a set of modifiers; the same
 * product with the same modifiers is one line with a higher quantity.
 */
export interface CartLine {
  /** productId + sorted modifier ids: identical choices share a line. */
  readonly key: string;
  readonly productId: string;
  readonly modifierIds: readonly string[];
  readonly quantity: number;
}

export interface Cart {
  readonly lines: readonly CartLine[];
  readonly note: string;
}

export const EMPTY_CART: Cart = { lines: [], note: '' };

/** Longest guest note (mirrors the API's limit). */
export const NOTE_MAX = 280;

export type CartAction =
  | {
      readonly type: 'add';
      readonly productId: string;
      readonly modifierIds: readonly string[];
      readonly quantity: number;
    }
  | { readonly type: 'setQuantity'; readonly key: string; readonly quantity: number }
  | { readonly type: 'remove'; readonly key: string }
  | { readonly type: 'note'; readonly note: string }
  | { readonly type: 'clear' }
  | { readonly type: 'load'; readonly cart: Cart };

export function lineKey(productId: string, modifierIds: readonly string[]): string {
  return [productId, ...[...modifierIds].sort()].join('|');
}

const clampQuantity = (quantity: number) =>
  Math.min(ORDER_LIMITS.maxQuantity, Math.max(0, Math.trunc(quantity)));

export function cartReducer(cart: Cart, action: CartAction): Cart {
  switch (action.type) {
    case 'add': {
      const quantity = clampQuantity(action.quantity);
      if (quantity === 0) return cart;
      const modifierIds = [...action.modifierIds].sort();
      const key = lineKey(action.productId, modifierIds);
      const existing = cart.lines.find((line) => line.key === key);
      if (existing !== undefined) {
        return {
          ...cart,
          lines: cart.lines.map((line) =>
            line.key === key
              ? { ...line, quantity: clampQuantity(line.quantity + quantity) }
              : line,
          ),
        };
      }
      if (cart.lines.length >= ORDER_LIMITS.linesPerOrder) return cart;
      return {
        ...cart,
        lines: [...cart.lines, { key, productId: action.productId, modifierIds, quantity }],
      };
    }
    case 'setQuantity': {
      const quantity = clampQuantity(action.quantity);
      return {
        ...cart,
        lines:
          quantity === 0
            ? cart.lines.filter((line) => line.key !== action.key)
            : cart.lines.map((line) => (line.key === action.key ? { ...line, quantity } : line)),
      };
    }
    case 'remove':
      return { ...cart, lines: cart.lines.filter((line) => line.key !== action.key) };
    case 'note':
      return { ...cart, note: action.note.slice(0, NOTE_MAX) };
    case 'clear':
      return EMPTY_CART;
    case 'load':
      return action.cart;
  }
}

export function itemCount(cart: Cart): number {
  return cart.lines.reduce((total, line) => total + line.quantity, 0);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A stored basket, read back defensively (it is the browser's storage: it
 * can be old, edited or broken). Anything that does not look right is
 * dropped rather than trusted.
 */
export function parseStoredCart(raw: string | null): Cart {
  if (raw === null) return EMPTY_CART;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return EMPTY_CART;
  }
  if (typeof value !== 'object' || value === null) return EMPTY_CART;
  const { lines, note } = value as { lines?: unknown; note?: unknown };
  let cart: Cart = { lines: [], note: typeof note === 'string' ? note.slice(0, NOTE_MAX) : '' };
  if (!Array.isArray(lines)) return cart;
  for (const line of lines.slice(0, ORDER_LIMITS.linesPerOrder)) {
    if (typeof line !== 'object' || line === null) continue;
    const { productId, modifierIds, quantity } = line as Record<string, unknown>;
    if (typeof productId !== 'string' || !UUID.test(productId)) continue;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity)) continue;
    if (!Array.isArray(modifierIds)) continue;
    const ids = modifierIds.filter((id): id is string => typeof id === 'string' && UUID.test(id));
    if (ids.length !== modifierIds.length || ids.length > ORDER_LIMITS.modifiersPerLine) continue;
    cart = cartReducer(cart, { type: 'add', productId, modifierIds: ids, quantity });
  }
  return cart;
}
