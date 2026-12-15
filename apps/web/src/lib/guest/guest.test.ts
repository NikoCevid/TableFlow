import { ApiError, NetworkError } from '@tableflow/api-client';
import { GUEST_SESSION_END_REASONS, ORDER_LIMITS } from '@tableflow/shared';
import { CANCEL_REASON_CODES, ORDER_STATUSES } from '@tableflow/types';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json' with { type: 'json' };
import hr from '../../../messages/hr.json' with { type: 'json' };
import type { GuestMenu } from '../api.ts';
import { EMPTY_CART, cartReducer, itemCount, lineKey, parseStoredCart } from './cart.ts';
import { findProduct, toCatalog } from './catalog.ts';
import { fingerprint, newPending, samePurchase } from './checkout.ts';
import { changedTotal, conflictReason, lineProblems, otherTable } from './order-problems.ts';
import { failureOutcome } from './send-outcome.ts';
import {
  GUEST_STEPS,
  guestCancelMessage,
  guestStatus,
  isOpen,
  placedText,
  stepIndex,
} from './order-status.ts';
import { orderRequest, priceCart } from './pricing.ts';
import { sessionEndReason } from './session-end.ts';
import { localized } from './text.ts';

const ids = {
  espresso: '0192f000-0000-7000-8000-000000000001',
  cappuccino: '0192f000-0000-7000-8000-000000000002',
  soldOut: '0192f000-0000-7000-8000-000000000003',
  milk: '0192f000-0000-7000-8000-0000000000a1',
  oat: '0192f000-0000-7000-8000-0000000000b1',
  soy: '0192f000-0000-7000-8000-0000000000b2',
  size: '0192f000-0000-7000-8000-0000000000a2',
  small: '0192f000-0000-7000-8000-0000000000b3',
  large: '0192f000-0000-7000-8000-0000000000b4',
  category: '0192f000-0000-7000-8000-0000000000c1',
};

const menu: GuestMenu = {
  currency: 'EUR',
  categories: [
    {
      id: ids.category,
      name: { hr: 'Kava', en: 'Coffee' },
      products: [
        {
          id: ids.espresso,
          name: { hr: 'Espresso' },
          description: null,
          priceGross: 180,
          basePriceGross: null,
          basePriceDate: null,
          imagePath: null,
          available: true,
          modifierGroups: [
            {
              id: ids.milk,
              name: { hr: 'Mlijeko' },
              minSelect: 0,
              maxSelect: 1,
              modifiers: [
                { id: ids.oat, name: { hr: 'Zobeno' }, priceDeltaGross: 30, available: true },
                { id: ids.soy, name: { hr: 'Sojino' }, priceDeltaGross: 30, available: false },
              ],
            },
          ],
        },
        {
          id: ids.cappuccino,
          name: { hr: 'Cappuccino' },
          description: { hr: 'S mlijekom' },
          priceGross: 250,
          basePriceGross: null,
          basePriceDate: null,
          imagePath: null,
          available: true,
          modifierGroups: [
            {
              id: ids.size,
              name: { hr: 'Veličina' },
              minSelect: 1,
              maxSelect: 1,
              modifiers: [
                { id: ids.small, name: { hr: 'Mala' }, priceDeltaGross: 0, available: true },
                { id: ids.large, name: { hr: 'Velika' }, priceDeltaGross: 70, available: true },
              ],
            },
          ],
        },
        {
          id: ids.soldOut,
          name: { hr: 'Matcha' },
          description: null,
          priceGross: 300,
          basePriceGross: null,
          basePriceDate: null,
          imagePath: null,
          available: false,
          modifierGroups: [],
        },
      ],
    },
  ],
};

const add = (productId: string, modifierIds: string[] = [], quantity = 1) =>
  ({ type: 'add', productId, modifierIds, quantity }) as const;

describe('cart', () => {
  it('the same product with the same choices is one line, whatever the order of choices', () => {
    let cart = cartReducer(EMPTY_CART, add(ids.espresso, [ids.oat]));
    cart = cartReducer(cart, add(ids.espresso, [ids.oat], 2));
    cart = cartReducer(cart, add(ids.espresso));
    expect(cart.lines.map((line) => line.quantity)).toEqual([3, 1]);
    expect(lineKey(ids.cappuccino, [ids.large, ids.small])).toBe(
      lineKey(ids.cappuccino, [ids.small, ids.large]),
    );
    expect(itemCount(cart)).toBe(4);
  });

  it('quantities stay within 1..99; zero removes the line', () => {
    let cart = cartReducer(EMPTY_CART, add(ids.espresso, [], 150));
    expect(cart.lines[0]?.quantity).toBe(ORDER_LIMITS.maxQuantity);
    const key = cart.lines[0]?.key ?? '';
    cart = cartReducer(cart, { type: 'setQuantity', key, quantity: 0 });
    expect(cart.lines).toEqual([]);
    expect(cartReducer(EMPTY_CART, add(ids.espresso, [], 0))).toBe(EMPTY_CART);
  });

  it('never holds more lines than an order may have', () => {
    let cart = EMPTY_CART;
    for (let n = 0; n < ORDER_LIMITS.linesPerOrder + 5; n += 1) {
      cart = cartReducer(cart, add(`0192f000-0000-7000-8000-${String(n).padStart(12, '0')}`));
    }
    expect(cart.lines).toHaveLength(ORDER_LIMITS.linesPerOrder);
  });

  it('a line note keeps the line apart: the same choice merges only with the same note (A-201)', () => {
    let cart = cartReducer(EMPTY_CART, add(ids.espresso, [ids.oat]));
    const plain = cart.lines[0]?.key ?? '';
    cart = cartReducer(cart, { type: 'lineNote', key: plain, note: 'Bez šećera' });
    // From the menu (no note): a new line, with a key of its own.
    cart = cartReducer(cart, add(ids.espresso, [ids.oat]));
    expect(cart.lines.map((line) => [line.note, line.quantity])).toEqual([
      ['Bez šećera', 1],
      ['', 1],
    ]);
    expect(new Set(cart.lines.map((line) => line.key)).size).toBe(2);
    // Editing a note keeps the line's key (the field keeps its focus).
    cart = cartReducer(cart, { type: 'lineNote', key: plain, note: 'Bez šećera, vruće' });
    expect(cart.lines[0]?.key).toBe(plain);
    // The same choice with the same note (a stored basket) merges.
    cart = cartReducer(cart, {
      ...add(ids.espresso, [ids.oat], 2),
      note: '  Bez šećera, vruće ',
    });
    expect(cart.lines.map((line) => line.quantity)).toEqual([3, 1]);
    expect(
      cartReducer(cart, { type: 'lineNote', key: plain, note: 'x'.repeat(400) }).lines[0]?.note,
    ).toHaveLength(280);
  });

  it('a line note is sent trimmed, and only when there is one; a stored one comes back', () => {
    let cart = cartReducer(EMPTY_CART, add(ids.espresso));
    cart = cartReducer(cart, add(ids.cappuccino));
    cart = cartReducer(cart, { type: 'lineNote', key: cart.lines[0]?.key ?? '', note: '  Topla ' });
    cart = cartReducer(cart, { type: 'lineNote', key: cart.lines[1]?.key ?? '', note: '   ' });
    expect(orderRequest(cart, 570).items).toEqual([
      { productId: ids.espresso, quantity: 1, modifierIds: [], note: 'Topla' },
      { productId: ids.cappuccino, quantity: 1, modifierIds: [] },
    ]);
    const back = parseStoredCart(JSON.stringify(cart));
    expect(back.lines.map((line) => line.note)).toEqual(['  Topla ', '   ']);
    expect(
      parseStoredCart(JSON.stringify({ lines: [{ ...cart.lines[0], note: 7 }] })).lines[0]?.note,
    ).toBe('');
  });

  it('the note is capped at 280 characters', () => {
    expect(cartReducer(EMPTY_CART, { type: 'note', note: 'x'.repeat(400) }).note).toHaveLength(280);
  });

  it('a stored basket is read back defensively', () => {
    expect(parseStoredCart(null)).toEqual(EMPTY_CART);
    expect(parseStoredCart('not json')).toEqual(EMPTY_CART);
    expect(parseStoredCart('[]')).toEqual(EMPTY_CART);
    const stored = parseStoredCart(
      JSON.stringify({
        note: 'Bez šećera',
        lines: [
          { productId: ids.espresso, modifierIds: [ids.oat], quantity: 2 },
          { productId: 'evil', modifierIds: [], quantity: 1 },
          { productId: ids.cappuccino, modifierIds: ['<script>'], quantity: 1 },
          { productId: ids.cappuccino, modifierIds: [], quantity: 1.5 },
          { productId: ids.cappuccino, modifierIds: [ids.small], quantity: 1000 },
        ],
      }),
    );
    expect(stored.note).toBe('Bez šećera');
    expect(stored.lines.map((line) => [line.productId, line.quantity])).toEqual([
      [ids.espresso, 2],
      [ids.cappuccino, 99],
    ]);
  });

  it('property: whatever is stored, what comes back is a valid basket', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const cart = parseStoredCart(JSON.stringify(value));
        expect(cart.lines.length).toBeLessThanOrEqual(ORDER_LIMITS.linesPerOrder);
        for (const line of cart.lines) {
          expect(line.quantity).toBeGreaterThanOrEqual(1);
          expect(line.quantity).toBeLessThanOrEqual(ORDER_LIMITS.maxQuantity);
        }
      }),
    );
  });
});

describe('pricing the basket with the shared rules', () => {
  it('prices products and modifiers per unit, times the quantity', () => {
    let cart = cartReducer(EMPTY_CART, add(ids.espresso, [ids.oat], 2));
    cart = cartReducer(cart, add(ids.cappuccino, [ids.large]));
    const priced = priceCart(menu, cart);
    expect(priced).toMatchObject({ ok: true, totalGross: (180 + 30) * 2 + (250 + 70) });
  });

  it('sold out products and modifiers, and broken choices, are found before sending', () => {
    expect(priceCart(menu, cartReducer(EMPTY_CART, add(ids.soldOut)))).toMatchObject({
      ok: false,
      problem: 'unavailable',
    });
    expect(priceCart(menu, cartReducer(EMPTY_CART, add(ids.espresso, [ids.soy])))).toMatchObject({
      ok: false,
      problem: 'unavailable',
    });
    expect(priceCart(menu, cartReducer(EMPTY_CART, add(ids.cappuccino)))).toMatchObject({
      ok: false,
      problem: 'invalid_selection',
    });
    expect(
      priceCart(menu, cartReducer(EMPTY_CART, add(ids.cappuccino, [ids.small, ids.large]))),
    ).toMatchObject({ ok: false, problem: 'invalid_selection' });
  });

  it('the request carries ids, quantities, choices and the agreed total: never a price', () => {
    let cart = cartReducer(EMPTY_CART, add(ids.espresso, [ids.oat], 2));
    expect(orderRequest(cart, 420)).toEqual({
      items: [{ productId: ids.espresso, quantity: 2, modifierIds: [ids.oat] }],
      expectedTotal: 420,
    });
    cart = cartReducer(cart, { type: 'note', note: '  bez šećera ' });
    expect(orderRequest(cart, 420).guestNote).toBe('bez šećera');
  });

  it('the catalogue shows what the menu shows, and finds products', () => {
    const catalogue = toCatalog(menu);
    expect(catalogue.get(ids.soldOut)?.available).toBe(false);
    expect(findProduct(menu, ids.cappuccino)?.priceGross).toBe(250);
    expect(findProduct(menu, '0192f000-0000-7000-8000-ffffffffffff')).toBeUndefined();
  });
});

describe('the pending order', () => {
  it('is the exact request with its key; "the same purchase" ignores key order', () => {
    const request = {
      items: [{ productId: ids.espresso, quantity: 1, modifierIds: [] }],
      expectedTotal: 180,
    };
    const pending = newPending(request, 'key-1');
    expect(pending).toMatchObject({ key: 'key-1', request });
    expect(samePurchase(pending, { expectedTotal: 180, items: request.items })).toBe(true);
    expect(samePurchase(pending, { ...request, guestNote: 'x' })).toBe(false);
    expect(samePurchase(pending, { ...request, expectedTotal: 200 })).toBe(false);
    expect(fingerprint({ b: 1, a: [{ d: 1, c: 2 }] })).toBe(
      fingerprint({ a: [{ c: 2, d: 1 }], b: 1 }),
    );
  });
});

describe('what a failed send means', () => {
  it('a refusal created nothing; no answer or a server failure may have', () => {
    expect(failureOutcome(new NetworkError(new Error('offline')))).toBe('unknown');
    expect(failureOutcome(new ApiError(502, 'INTERNAL_ERROR', {}, undefined, 'x'))).toBe('unknown');
    expect(failureOutcome(new ApiError(409, 'PRICE_CHANGED', {}, undefined, 'x'))).toBe('refused');
    expect(
      failureOutcome(new ApiError(409, 'CONFLICT', { reason: 'busy_try_again' }, undefined, 'x')),
    ).toBe('refused');
    expect(failureOutcome(new ApiError(429, 'RATE_LIMITED', {}, undefined, 'x'))).toBe('refused');
  });
});

describe('reading the server refusals', () => {
  const refusal = (
    status: number,
    code: 'PRODUCT_UNAVAILABLE' | 'VALIDATION_FAILED' | 'PRICE_CHANGED' | 'CONFLICT',
    details: Record<string, unknown>,
  ) => new ApiError(status, code, details, undefined, 'x');

  it('marks the lines the server named', () => {
    expect([
      ...lineProblems(
        refusal(409, 'PRODUCT_UNAVAILABLE', {
          unavailable: [{ line: 1, productId: ids.espresso }, { line: 'x' }],
        }),
      ),
    ]).toEqual([[1, 'unavailable']]);
    expect([
      ...lineProblems(
        refusal(422, 'VALIDATION_FAILED', {
          reason: 'invalid_selection',
          issues: [{ path: 'items.2.modifierIds', message: 'too_few' }, { path: 'weird' }],
        }),
      ),
    ]).toEqual([[2, 'invalid']]);
    expect(lineProblems(new Error('x')).size).toBe(0);
  });

  it('reads the new total and the conflict reason only when well formed', () => {
    expect(changedTotal(refusal(409, 'PRICE_CHANGED', { totalGross: 999 }))).toBe(999);
    expect(changedTotal(refusal(409, 'PRICE_CHANGED', { totalGross: '999' }))).toBeNull();
    expect(changedTotal(refusal(409, 'PRICE_CHANGED', { totalGross: -1 }))).toBeNull();
    expect(conflictReason(refusal(409, 'CONFLICT', { reason: 'busy_try_again' }))).toBe(
      'busy_try_again',
    );
    expect(conflictReason(new Error('x'))).toBeNull();
    expect(
      otherTable(
        refusal(409, 'CONFLICT', { reason: 'other_table', currentTable: '4', scannedTable: '7' }),
      ),
    ).toEqual({ current: '4', scanned: '7' });
    expect(otherTable(refusal(409, 'CONFLICT', { reason: 'other_table' }))).toBeNull();
  });
});

describe('texts', () => {
  it('a menu text in the guest language, Croatian otherwise', () => {
    expect(localized({ hr: 'Kava', en: 'Coffee' }, 'en')).toBe('Coffee');
    expect(localized({ hr: 'Kava' }, 'de')).toBe('Kava');
    expect(localized({ hr: 'Kava', it: '  ' }, 'it')).toBe('Kava');
  });

  it('every order status has a guest text, and the guest steps are in order', () => {
    for (const status of ORDER_STATUSES) {
      expect(
        (hr.guest.orders.status as Record<string, string>)[guestStatus(status)],
        status,
      ).toEqual(expect.any(String));
    }
    expect(stepIndex('PENDING')).toBe(0);
    expect(stepIndex('CONFIRMED')).toBe(1);
    // "Dovršeno" delivers it: the last step (A-212 C).
    expect(stepIndex('DELIVERED')).toBe(GUEST_STEPS.length - 1);
    // An older order in preparation or ready is simply accepted.
    expect(guestStatus('IN_PREPARATION')).toBe('CONFIRMED');
    expect(guestStatus('READY')).toBe('CONFIRMED');
    expect(stepIndex('CANCELLED')).toBe(-1);
    expect(isOpen('READY')).toBe(true);
    expect(isOpen('CANCELLED')).toBe(false);
  });

  it('the "just sent" screen thanks while it waits and says "accepted" once taken (A-224)', () => {
    const t = (locale: typeof hr, key: string) =>
      (locale.guest.orders as unknown as Record<string, string>)[key];
    const pending = placedText('PENDING');
    expect(t(hr, pending.title)).toBe('Hvala, narudžba je stigla.');
    expect(t(hr, pending.intro)).toBe('Konobar je vidi odmah i uskoro će je prihvatiti.');
    for (const status of ['CONFIRMED', 'IN_PREPARATION', 'READY'] as const) {
      const accepted = placedText(status);
      expect(t(hr, accepted.title), status).toBe('Narudžba je prihvaćena.');
      expect(t(hr, accepted.intro), status).toBe('Još malo i stiže!');
      expect(t(en, accepted.title), status).toBe('Your order has been accepted.');
      expect(t(en, accepted.intro), status).toBe("Almost there, it's on its way!");
    }
    expect(t(en, pending.title)).toBe('Thank you, we have your order.');
    // Delivered and cancelled keep the thanks; the pill says what happened.
    expect(placedText('DELIVERED')).toEqual(pending);
    expect(placedText('CANCELLED')).toEqual(pending);
  });

  it('every cancellation code has the agreed guest sentence, OTHER reads as ASK_STAFF (A-201)', () => {
    const texts = hr.cancelReason as Record<string, string>;
    expect(texts).toEqual({
      SOLD_OUT: 'Artikl je upravo rasprodan.',
      NOT_SERVING_NOW: 'Ovo trenutno ne poslužujemo.',
      DUPLICATE: 'Narudžba je poslana dvaput, jednu smo otkazali.',
      ASK_STAFF: 'Molimo, obratite se konobaru.',
      OTHER: 'Molimo, obratite se konobaru.',
      NOBODY_AT_TABLE: 'Za stolom nije bilo nikoga.',
      legacy: 'Otkazano. Molimo, obratite se konobaru.',
    });
    for (const code of CANCEL_REASON_CODES) {
      expect(texts[guestCancelMessage(code)], code).toEqual(expect.any(String));
    }
    expect(guestCancelMessage('OTHER')).toBe('ASK_STAFF');
    // No code (older orders, a replayed answer) and an unknown code (a newer server).
    for (const missing of [null, undefined, 'KITCHEN_CLOSED', 42]) {
      expect(guestCancelMessage(missing)).toBe('legacy');
    }
  });

  it('the guest is told to pay the waiter and that an order is not a receipt', () => {
    expect(hr.guest.payNote).toMatch(/konobaru/);
    expect(hr.guest.payNote).toMatch(/nije račun/);
  });
});

describe('why the session ended (A-212 D)', () => {
  const expired = (details: Record<string, unknown>) =>
    new ApiError(401, 'SESSION_EXPIRED', details, undefined, 'expired');

  it('reads the reason of a 401 SESSION_EXPIRED, and has a sentence for each', () => {
    expect(sessionEndReason(expired({ reason: 'idle' }))).toBe('idle');
    const texts = hr.guest.noSession as Record<string, string>;
    // Every reason the server can give has its own sentence.
    for (const reason of GUEST_SESSION_END_REASONS) {
      expect(sessionEndReason(expired({ reason })), reason).toBe(reason);
      expect(texts[reason], reason).toMatch(/skenirajte QR kod/i);
    }
  });

  it('no reason, an unknown one, another error: none (the general sentence)', () => {
    expect(sessionEndReason(expired({}))).toBeUndefined();
    expect(sessionEndReason(expired({ reason: 'kitchen_closed' }))).toBeUndefined();
    expect(
      sessionEndReason(new ApiError(401, 'UNAUTHENTICATED', { reason: 'idle' }, undefined, 'x')),
    ).toBeUndefined();
    expect(sessionEndReason(new Error('idle'))).toBeUndefined();
  });
});
