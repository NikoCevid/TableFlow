import { ORDER_LIMITS } from '@tableflow/shared';

/**
 * The basket lives in the browser only (the server knows nothing until the
 * order is sent). A line is a product with a set of modifiers and the
 * guest's note on it; the same product with the same modifiers AND the same
 * note is one line with a higher quantity (A-201 part 2). A line with a note
 * stays apart from the same product without one.
 */
export interface CartLine {
  /**
   * The line's identity in this basket (productId + sorted modifier ids, and
   * a counter when the same choice is there twice with different notes). It
   * does not change when the note is edited.
   */
  readonly key: string;
  readonly productId: string;
  readonly modifierIds: readonly string[];
  readonly quantity: number;
  /** The guest's note on this line, as typed ('' for none). */
  readonly note: string;
}

export interface Cart {
  readonly lines: readonly CartLine[];
  readonly note: string;
}

export const EMPTY_CART: Cart = { lines: [], note: '' };

/** Longest guest note, for the order and for each line (mirrors the API's limit). */
export const NOTE_MAX = 280;

export type CartAction =
  | {
      readonly type: 'add';
      readonly productId: string;
      readonly modifierIds: readonly string[];
      readonly quantity: number;
      /** A line note ('' or omitted for none). */
      readonly note?: string;
    }
  | { readonly type: 'setQuantity'; readonly key: string; readonly quantity: number }
  | { readonly type: 'lineNote'; readonly key: string; readonly note: string }
  | { readonly type: 'remove'; readonly key: string }
  | { readonly type: 'note'; readonly note: string }
  | { readonly type: 'clear' }
  | { readonly type: 'load'; readonly cart: Cart };

export function lineKey(productId: string, modifierIds: readonly string[]): string {
  return [productId, ...[...modifierIds].sort()].join('|');
}

/** The same choice on another line: product, modifiers and note all equal. */
const sameChoice = (
  line: CartLine,
  productId: string,
  modifierIds: readonly string[],
  note: string,
) =>
  line.productId === productId &&
  line.note.trim() === note.trim() &&
  line.modifierIds.length === modifierIds.length &&
  line.modifierIds.every((id, index) => id === modifierIds[index]);

/** A key no line of the basket has yet. */
function freeKey(lines: readonly CartLine[], base: string): string {
  if (!lines.some((line) => line.key === base)) return base;
  for (let n = 2; ; n += 1) {
    const key = `${base}#${String(n)}`;
    if (!lines.some((line) => line.key === key)) return key;
  }
}

const clampQuantity = (quantity: number) =>
  Math.min(ORDER_LIMITS.maxQuantity, Math.max(0, Math.trunc(quantity)));

export function cartReducer(cart: Cart, action: CartAction): Cart {
  switch (action.type) {
    case 'add': {
      const quantity = clampQuantity(action.quantity);
      if (quantity === 0) return cart;
      const modifierIds = [...action.modifierIds].sort();
      const note = (action.note ?? '').slice(0, NOTE_MAX);
      const existing = cart.lines.find((line) =>
        sameChoice(line, action.productId, modifierIds, note),
      );
      if (existing !== undefined) {
        return {
          ...cart,
          lines: cart.lines.map((line) =>
            line.key === existing.key
              ? { ...line, quantity: clampQuantity(line.quantity + quantity) }
              : line,
          ),
        };
      }
      if (cart.lines.length >= ORDER_LIMITS.linesPerOrder) return cart;
      const key = freeKey(cart.lines, lineKey(action.productId, modifierIds));
      return {
        ...cart,
        lines: [...cart.lines, { key, productId: action.productId, modifierIds, quantity, note }],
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
    case 'lineNote':
      return {
        ...cart,
        lines: cart.lines.map((line) =>
          line.key === action.key ? { ...line, note: action.note.slice(0, NOTE_MAX) } : line,
        ),
      };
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
    const { productId, modifierIds, quantity, note: lineNote } = line as Record<string, unknown>;
    if (typeof productId !== 'string' || !UUID.test(productId)) continue;
    if (typeof quantity !== 'number' || !Number.isInteger(quantity)) continue;
    if (!Array.isArray(modifierIds)) continue;
    const ids = modifierIds.filter((id): id is string => typeof id === 'string' && UUID.test(id));
    if (ids.length !== modifierIds.length || ids.length > ORDER_LIMITS.modifiersPerLine) continue;
    cart = cartReducer(cart, {
      type: 'add',
      productId,
      modifierIds: ids,
      quantity,
      note: typeof lineNote === 'string' ? lineNote : '',
    });
  }
  return cart;
}
