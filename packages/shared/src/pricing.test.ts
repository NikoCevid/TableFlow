import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type CatalogGroup,
  type CatalogModifier,
  type CatalogProduct,
  ORDER_LIMITS,
  type PricingResult,
  priceOrder,
} from './pricing.ts';

const modifier = (id: string, priceDeltaGross: number, extra: Partial<CatalogModifier> = {}) => ({
  id,
  name: { hr: `Mod ${id}`, en: `Mod ${id} (en)` },
  priceDeltaGross,
  active: true,
  available: true,
  ...extra,
});

const group = (
  id: string,
  minSelect: number,
  maxSelect: number,
  modifiers: CatalogModifier[],
  extra: Partial<CatalogGroup> = {},
): CatalogGroup => ({
  id,
  name: { hr: `Grupa ${id}` },
  minSelect,
  maxSelect,
  active: true,
  modifiers,
  ...extra,
});

const product = (
  id: string,
  priceGross: number,
  groups: CatalogGroup[] = [],
  extra: Partial<CatalogProduct> = {},
): CatalogProduct => ({
  id,
  name: { hr: `Proizvod ${id}`, en: 'English name' },
  priceGross,
  active: true,
  available: true,
  categoryVisible: true,
  groups,
  ...extra,
});

const catalogue = (...products: CatalogProduct[]) => new Map(products.map((p) => [p.id, p]));

const milk = group('milk', 0, 1, [modifier('oat', 50), modifier('soy', 40)]);
const size = group('size', 1, 1, [modifier('small', 0), modifier('large', 80)]);
const extras = group('extras', 0, 3, [
  modifier('shot', 60),
  modifier('cream', 30),
  modifier('syrup', 25),
]);

function ok(result: PricingResult) {
  if (!result.ok) throw new Error(`expected a priced order, got ${result.problem}`);
  return result;
}

describe('priceOrder: prices come from the catalogue', () => {
  it('prices plain products and multiplies by quantity', () => {
    const result = ok(
      priceOrder(catalogue(product('a', 180), product('b', 320)), [
        { productId: 'a', quantity: 2, modifierIds: [] },
        { productId: 'b', quantity: 1, modifierIds: [] },
      ]),
    );
    expect(result.lines.map((l) => [l.unitPriceGross, l.quantity, l.lineTotalGross])).toEqual([
      [180, 2, 360],
      [320, 1, 320],
    ]);
    expect(result.totalGross).toBe(680);
  });

  it('adds modifier deltas PER UNIT and keeps names as they are now (Croatian)', () => {
    const result = ok(
      priceOrder(catalogue(product('latte', 250, [size, milk, extras])), [
        { productId: 'latte', quantity: 3, modifierIds: ['shot', 'large', 'oat', 'cream'] },
      ]),
    );
    const [line] = result.lines;
    expect(line).toMatchObject({
      productName: 'Proizvod latte',
      productNameI18n: expect.objectContaining({ hr: 'Proizvod latte' }) as unknown,
      unitPriceGross: 250,
      modifiersTotalGross: 80 + 50 + 60 + 30,
      lineTotalGross: (250 + 220) * 3,
    });
    // A-216: every language the menu had comes along.
    expect(line?.modifiers[0]?.nameI18n).toEqual({ hr: 'Mod large', en: 'Mod large (en)' });
    // In the product's group order, then in the order chosen.
    expect(
      line?.modifiers.map((m) => [m.modifierId, m.name, m.groupName, m.priceDeltaGross]),
    ).toEqual([
      ['large', 'Mod large', 'Grupa size', 80],
      ['oat', 'Mod oat', 'Grupa milk', 50],
      ['shot', 'Mod shot', 'Grupa extras', 60],
      ['cream', 'Mod cream', 'Grupa extras', 30],
    ]);
    expect(result.totalGross).toBe(1410);
  });

  it('a free product and free modifiers are fine', () => {
    const result = ok(
      priceOrder(catalogue(product('water', 0, [size])), [
        { productId: 'water', quantity: 1, modifierIds: ['small'] },
      ]),
    );
    expect(result.totalGross).toBe(0);
  });
});

describe('priceOrder: what cannot be ordered right now', () => {
  const cases: [string, CatalogProduct][] = [
    ['inactive', product('p', 100, [], { active: false })],
    ['sold out', product('p', 100, [], { available: false })],
    ['in a hidden category', product('p', 100, [], { categoryVisible: false })],
    ['with a required group that has nothing to choose', product('p', 100, [group('g', 1, 1, [])])],
    [
      'with a required group whose only modifier is sold out',
      product('p', 100, [group('g', 1, 1, [modifier('m', 0, { available: false })])]),
    ],
  ];
  it.each(cases)('a product that is %s', (_name, item) => {
    expect(priceOrder(catalogue(item), [{ productId: 'p', quantity: 1, modifierIds: [] }])).toEqual(
      {
        ok: false,
        problem: 'unavailable',
        unavailable: [{ line: 0, productId: 'p' }],
      },
    );
  });

  it('an unknown or deleted product', () => {
    expect(priceOrder(catalogue(), [{ productId: 'ghost', quantity: 1, modifierIds: [] }])).toEqual(
      {
        ok: false,
        problem: 'unavailable',
        unavailable: [{ line: 0, productId: 'ghost' }],
      },
    );
  });

  it.each([
    ['sold out', group('milk', 0, 1, [modifier('oat', 50, { available: false })])],
    ['hidden', group('milk', 0, 1, [modifier('oat', 50, { active: false })])],
    [
      'in a group that is switched off',
      group('milk', 0, 1, [modifier('oat', 50)], { active: false }),
    ],
    ['in no group of this product', group('milk', 0, 1, [])],
  ])('a modifier that is %s', (_name, milkGroup) => {
    const result = priceOrder(catalogue(product('p', 100, [milkGroup])), [
      { productId: 'p', quantity: 1, modifierIds: ['oat'] },
    ]);
    expect(result).toEqual({
      ok: false,
      problem: 'unavailable',
      unavailable: [{ line: 0, productId: 'p', modifierId: 'oat' }],
    });
  });

  it('a modifier of another product is not a modifier of this one', () => {
    const result = priceOrder(catalogue(product('tea', 100), product('latte', 250, [milk])), [
      { productId: 'tea', quantity: 1, modifierIds: ['oat'] },
    ]);
    expect(result).toMatchObject({ ok: false, problem: 'unavailable' });
  });

  it('lists every unavailable choice at once, in request order', () => {
    const result = priceOrder(
      catalogue(
        product('a', 100),
        product('b', 100, [], { available: false }),
        product('c', 100, [milk]),
      ),
      [
        { productId: 'a', quantity: 1, modifierIds: [] },
        { productId: 'b', quantity: 1, modifierIds: [] },
        { productId: 'c', quantity: 1, modifierIds: ['nope', 'oat', 'gone'] },
        { productId: 'x', quantity: 1, modifierIds: [] },
      ],
    );
    expect(result).toEqual({
      ok: false,
      problem: 'unavailable',
      unavailable: [
        { line: 1, productId: 'b' },
        { line: 2, productId: 'c', modifierId: 'nope' },
        { line: 2, productId: 'c', modifierId: 'gone' },
        { line: 3, productId: 'x' },
      ],
    });
  });

  it('a group that is switched off does not require anything', () => {
    const off = group('size', 1, 1, [modifier('small', 0)], { active: false });
    expect(
      ok(
        priceOrder(catalogue(product('p', 100, [off])), [
          { productId: 'p', quantity: 1, modifierIds: [] },
        ]),
      ).totalGross,
    ).toBe(100);
  });
});

describe('priceOrder: the rules of a group', () => {
  const latte = product('latte', 250, [size, milk, extras]);
  const price = (modifierIds: string[]) =>
    priceOrder(catalogue(latte), [{ productId: 'latte', quantity: 1, modifierIds }]);

  it('a required group must be chosen from', () => {
    expect(price([])).toEqual({
      ok: false,
      problem: 'invalid_selection',
      invalid: [{ line: 0, groupId: 'size', reason: 'too_few' }],
    });
  });

  it('no more than the maximum', () => {
    expect(price(['small', 'large'])).toMatchObject({
      problem: 'invalid_selection',
      invalid: [{ groupId: 'size', reason: 'too_many' }],
    });
    expect(price(['small', 'oat', 'soy'])).toMatchObject({
      invalid: [{ groupId: 'milk', reason: 'too_many' }],
    });
  });

  it('never the same modifier twice', () => {
    expect(price(['small', 'shot', 'shot'])).toMatchObject({
      invalid: [{ groupId: 'extras', reason: 'duplicate_modifier' }],
    });
  });

  it('unavailable is judged before the rules', () => {
    expect(price(['ghost'])).toMatchObject({ problem: 'unavailable' });
  });

  it('exactly at the limits is fine', () => {
    expect(ok(price(['large', 'shot', 'cream', 'syrup'])).totalGross).toBe(250 + 80 + 60 + 30 + 25);
  });
});

describe('priceOrder: amounts an order cannot hold', () => {
  it('a line or an order over the maximum', () => {
    const expensive = product('gold', 100_000_000);
    expect(
      priceOrder(catalogue(expensive), [{ productId: 'gold', quantity: 20, modifierIds: [] }]),
    ).toEqual({
      ok: true,
      lines: expect.any(Array) as unknown,
      totalGross: 2_000_000_000,
    });
    expect(
      priceOrder(catalogue(expensive), [{ productId: 'gold', quantity: 21, modifierIds: [] }]),
    ).toEqual({ ok: false, problem: 'too_large' });
    expect(
      priceOrder(catalogue(expensive), [
        { productId: 'gold', quantity: 15, modifierIds: [] },
        { productId: 'gold', quantity: 15, modifierIds: [] },
      ]),
    ).toEqual({ ok: false, problem: 'too_large' });
  });

  it('modifiers that add up to more than a price may be', () => {
    const many = group('many', 0, 3, [
      modifier('a', 50_000_000),
      modifier('b', 50_000_000),
      modifier('c', 1),
    ]);
    const item = product('p', 0, [many]);
    expect(
      ok(priceOrder(catalogue(item), [{ productId: 'p', quantity: 1, modifierIds: ['a', 'b'] }]))
        .totalGross,
    ).toBe(100_000_000);
    expect(
      priceOrder(catalogue(item), [{ productId: 'p', quantity: 1, modifierIds: ['a', 'b', 'c'] }]),
    ).toEqual({ ok: false, problem: 'too_large' });
  });
});

describe('priceOrder: properties', () => {
  const priceArb = fc.integer({ min: 0, max: 100_000 });
  const lineArb = fc.record({
    productIndex: fc.nat({ max: 4 }),
    quantity: fc.integer({ min: 1, max: ORDER_LIMITS.maxQuantity }),
    withMilk: fc.boolean(),
  });

  it('the total is the sum of the lines, every line is (unit + modifiers) x quantity, and nothing is fractional', () => {
    fc.assert(
      fc.property(
        fc.array(priceArb, { minLength: 5, maxLength: 5 }),
        fc.array(lineArb, { minLength: 1, maxLength: 20 }),
        (prices, lines) => {
          const products = prices.map((price, index) =>
            product(`p${String(index)}`, price, [milk]),
          );
          const result = priceOrder(
            catalogue(...products),
            lines.map((line) => ({
              productId: `p${String(line.productIndex)}`,
              quantity: line.quantity,
              modifierIds: line.withMilk ? ['oat'] : [],
            })),
          );
          if (!result.ok) return false;
          const sum = result.lines.reduce((total, line) => total + line.lineTotalGross, 0);
          return (
            sum === result.totalGross &&
            result.lines.every(
              (line, index) =>
                Number.isInteger(line.lineTotalGross) &&
                line.unitPriceGross === prices[lines[index]?.productIndex ?? 0] &&
                line.modifiersTotalGross === (lines[index]?.withMilk === true ? 50 : 0) &&
                line.lineTotalGross ===
                  (line.unitPriceGross + line.modifiersTotalGross) * line.quantity,
            )
          );
        },
      ),
    );
  });

  it('the order of the lines does not change the total', () => {
    fc.assert(
      fc.property(fc.array(lineArb, { minLength: 1, maxLength: 10 }), (lines) => {
        const products = [0, 1, 2, 3, 4].map((i) => product(`p${String(i)}`, 100 + i * 37, [milk]));
        const request = lines.map((line) => ({
          productId: `p${String(line.productIndex)}`,
          quantity: line.quantity,
          modifierIds: line.withMilk ? ['oat'] : [],
        }));
        const forward = ok(priceOrder(catalogue(...products), request));
        const backward = ok(priceOrder(catalogue(...products), [...request].reverse()));
        return forward.totalGross === backward.totalGross;
      }),
    );
  });
});
