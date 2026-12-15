import { isSelectionValid } from '@tableflow/shared';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { GuestMenu, GuestModifierGroup, GuestProduct } from '../api.ts';
import { EMPTY_CART, cartReducer } from './cart.ts';
import {
  addsDirectly,
  choiceTotal,
  chosenIds,
  countInCart,
  currentChoices,
  defaultChoices,
  describeChoice,
  invalidGroups,
  isSingleChoice,
  lineToDecrease,
  toggleChoice,
} from './choices.ts';

const id = (n: number) => `0192f000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;

const milk: GuestModifierGroup = {
  id: id(0xa1),
  name: { hr: 'Mlijeko' },
  minSelect: 0,
  maxSelect: 1,
  modifiers: [
    { id: id(0xb1), name: { hr: 'Zobeno mlijeko' }, priceDeltaGross: 50, available: true },
    { id: id(0xb2), name: { hr: 'Sojino mlijeko' }, priceDeltaGross: 50, available: false },
    { id: id(0xb3), name: { hr: 'Mlijeko bez laktoze' }, priceDeltaGross: 40, available: true },
  ],
};
const kind: GuestModifierGroup = {
  id: id(0xa2),
  name: { hr: 'Vrsta čaja' },
  minSelect: 1,
  maxSelect: 1,
  modifiers: [
    { id: id(0xc1), name: { hr: 'Zeleni' }, priceDeltaGross: 0, available: true },
    { id: id(0xc2), name: { hr: 'Voćni' }, priceDeltaGross: 20, available: true },
  ],
};
const extras: GuestModifierGroup = {
  id: id(0xa3),
  name: { hr: 'Dodaci' },
  minSelect: 0,
  maxSelect: 2,
  modifiers: [
    { id: id(0xd1), name: { hr: 'Med' }, priceDeltaGross: 30, available: true },
    { id: id(0xd2), name: { hr: 'Limun' }, priceDeltaGross: 10, available: true },
    { id: id(0xd3), name: { hr: 'Đumbir' }, priceDeltaGross: 40, available: true },
  ],
};

const product = (
  n: number,
  name: string,
  priceGross: number,
  modifierGroups: GuestModifierGroup[] = [],
): GuestProduct => ({
  id: id(n),
  name: { hr: name },
  description: null,
  priceGross,
  basePriceGross: null,
  basePriceDate: null,
  imagePath: null,
  available: true,
  modifierGroups,
});

const cola = product(1, 'Coca-Cola', 300);
const macchiato = product(2, 'Macchiato', 200, [milk]);
const tea = product(3, 'Čaj', 250, [kind, extras]);
const menu: GuestMenu = {
  currency: 'EUR',
  categories: [{ id: id(0xe1), name: { hr: 'Pića' }, products: [cola, macchiato, tea] }],
};

describe('A-215: the default choice', () => {
  it('chooses nothing: "Bez" in an optional group, nothing in a required one', () => {
    expect(defaultChoices(tea.modifierGroups)).toEqual({ [kind.id]: [], [extras.id]: [] });
    expect(defaultChoices([])).toEqual({});
  });

  it('lets an optional group be added at once, and stops a required one', () => {
    expect(invalidGroups(macchiato, defaultChoices(macchiato.modifierGroups))).toEqual([]);
    expect(choiceTotal(menu, macchiato, defaultChoices(macchiato.modifierGroups))).toBe(200);
    expect(invalidGroups(tea, defaultChoices(tea.modifierGroups))).toEqual([kind.id]);
    expect(choiceTotal(menu, tea, defaultChoices(tea.modifierGroups))).toBeNull();
  });

  it('adds directly only a product that asks nothing', () => {
    expect(addsDirectly(cola)).toBe(true);
    expect(addsDirectly(macchiato)).toBe(false);
  });
});

describe('A-215: toggling an option', () => {
  it('replaces the answer of a one-answer group', () => {
    expect(isSingleChoice(milk)).toBe(true);
    expect(toggleChoice(milk, [], id(0xb1))).toEqual([id(0xb1)]);
    expect(toggleChoice(milk, [id(0xb1)], id(0xb3))).toEqual([id(0xb3)]);
  });

  it('keeps the answer of a required one-answer group when it is touched again', () => {
    expect(toggleChoice(kind, [id(0xc1)], id(0xc1))).toEqual([id(0xc1)]);
  });

  it('never chooses a sold-out option or one the group does not have', () => {
    expect(toggleChoice(milk, [], id(0xb2))).toEqual([]);
    expect(toggleChoice(milk, [id(0xb1)], id(0xff))).toEqual([id(0xb1)]);
  });

  it('adds and takes away in a group of several, up to maxSelect', () => {
    expect(isSingleChoice(extras)).toBe(false);
    let selected = toggleChoice(extras, [], id(0xd1));
    selected = toggleChoice(extras, selected, id(0xd2));
    expect(selected).toEqual([id(0xd1), id(0xd2)]);
    expect(toggleChoice(extras, selected, id(0xd3))).toEqual(selected);
    expect(toggleChoice(extras, selected, id(0xd1))).toEqual([id(0xd2)]);
  });

  it('never leaves a selection the server would refuse for being too large or doubled', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...extras.modifiers.map((m) => m.id))), (touches) => {
        const selected = touches.reduce<readonly string[]>(
          (current, touched) => toggleChoice(extras, current, touched),
          [],
        );
        expect(isSelectionValid(extras, selected)).toBe(true);
      }),
    );
  });
});

describe('A-215: min/max and the amount on "Dodaj"', () => {
  it('names the groups that are not answered, in menu order', () => {
    expect(invalidGroups(tea, { [kind.id]: [], [extras.id]: [] })).toEqual([kind.id]);
    expect(invalidGroups(tea, { [kind.id]: [id(0xc1)], [extras.id]: [] })).toEqual([]);
    expect(
      invalidGroups(tea, { [kind.id]: [id(0xc1)], [extras.id]: [id(0xd1), id(0xd2), id(0xd3)] }),
    ).toEqual([extras.id]);
  });

  it('prices the choice by the shared rules', () => {
    expect(choiceTotal(menu, macchiato, { [milk.id]: [id(0xb1)] })).toBe(250);
    expect(choiceTotal(menu, macchiato, { [milk.id]: [id(0xb3)] })).toBe(240);
    expect(
      choiceTotal(menu, tea, { [kind.id]: [id(0xc2)], [extras.id]: [id(0xd1), id(0xd2)] }),
    ).toBe(250 + 20 + 30 + 10);
    expect(choiceTotal(menu, tea, { [kind.id]: [id(0xc1)], [extras.id]: [] }, 3)).toBe(750);
    expect(chosenIds(tea, { [extras.id]: [id(0xd2)], [kind.id]: [id(0xc1)] })).toEqual([
      id(0xc1),
      id(0xd2),
    ]);
  });

  it('follows a live price change', () => {
    const dearer: GuestMenu = {
      ...menu,
      categories: [{ ...menu.categories[0]!, products: [{ ...macchiato, priceGross: 230 }] }],
    };
    expect(choiceTotal(dearer, macchiato, { [milk.id]: [id(0xb1)] })).toBe(280);
  });

  it('drops options that went sold out since they were chosen', () => {
    const soldOat: GuestProduct = {
      ...macchiato,
      modifierGroups: [
        {
          ...milk,
          modifiers: milk.modifiers.map((m) =>
            m.id === id(0xb1) ? { ...m, available: false } : m,
          ),
        },
      ],
    };
    expect(currentChoices(soldOat, { [milk.id]: [id(0xb1)] })).toEqual({ [milk.id]: [] });
    expect(currentChoices(macchiato, { [milk.id]: [id(0xb1)] })).toEqual({
      [milk.id]: [id(0xb1)],
    });
  });
});

describe('A-215: the confirmation and the count on the list', () => {
  it('names the extras in lower case after the product', () => {
    expect(describeChoice(macchiato, [], 'hr')).toBe('Macchiato');
    expect(describeChoice(macchiato, [id(0xb1)], 'hr')).toBe('Macchiato (zobeno mlijeko)');
    expect(describeChoice(tea, [id(0xc2), id(0xd1)], 'hr')).toBe('Čaj (voćni, med)');
  });

  it('counts a product over all its lines, and "−" takes from the line without a note', () => {
    let cart = cartReducer(EMPTY_CART, {
      type: 'add',
      productId: macchiato.id,
      modifierIds: [],
      quantity: 1,
    });
    cart = cartReducer(cart, {
      type: 'add',
      productId: macchiato.id,
      modifierIds: [id(0xb1)],
      quantity: 2,
    });
    cart = cartReducer(cart, { type: 'add', productId: cola.id, modifierIds: [], quantity: 1 });
    expect(countInCart(cart, macchiato.id)).toBe(3);
    expect(countInCart(cart, cola.id)).toBe(1);
    expect(countInCart(cart, tea.id)).toBe(0);

    cart = cartReducer(cart, {
      type: 'add',
      productId: cola.id,
      modifierIds: [],
      quantity: 1,
      note: 'bez leda',
    });
    expect(lineToDecrease(cart, cola.id)?.note).toBe('');
    const plain = lineToDecrease(cart, cola.id);
    cart = cartReducer(cart, { type: 'remove', key: plain?.key ?? '' });
    expect(lineToDecrease(cart, cola.id)?.note).toBe('bez leda');
    expect(lineToDecrease(cart, tea.id)).toBeUndefined();
  });
});
