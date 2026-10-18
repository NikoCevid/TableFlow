import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MONEY_MAX_MINOR_UNITS,
  MoneyError,
  add,
  averageMinorUnits,
  equals,
  formatMoney,
  money,
  multiply,
  parseToMinorUnits,
  subtract,
  sum,
  taxFromGross,
  zero,
} from './money.ts';

const eur = (amount: number) => money(amount, 'EUR');
const amountArb = fc.integer({ min: -1_000_000, max: 1_000_000 });

function expectMoneyError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(MoneyError);
    expect((error as MoneyError).code).toBe(code);
    return;
  }
  throw new Error(`Expected MoneyError ${code}, but nothing was thrown`);
}

describe('money()', () => {
  it('creates an immutable value', () => {
    const value = eur(350);
    expect(value).toEqual({ amount: 350, currency: 'EUR' });
    expect(Object.isFrozen(value)).toBe(true);
  });

  it('normalises negative zero', () => {
    expect(Object.is(eur(-0).amount, 0)).toBe(true);
  });

  it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY, 0.1 + 0.2, Number.MAX_SAFE_INTEGER + 1])(
    'rejects non-integer amount %s',
    (amount) => {
      expectMoneyError(() => eur(amount), 'NOT_AN_INTEGER');
    },
  );

  it('rejects a numeric string', () => {
    expectMoneyError(() => money('350' as unknown as number, 'EUR'), 'NOT_AN_INTEGER');
  });

  it('enforces the supported range in both directions', () => {
    expect(eur(MONEY_MAX_MINOR_UNITS).amount).toBe(MONEY_MAX_MINOR_UNITS);
    expect(eur(-MONEY_MAX_MINOR_UNITS).amount).toBe(-MONEY_MAX_MINOR_UNITS);
    expectMoneyError(() => eur(MONEY_MAX_MINOR_UNITS + 1), 'OUT_OF_RANGE');
    expectMoneyError(() => eur(-MONEY_MAX_MINOR_UNITS - 1), 'OUT_OF_RANGE');
  });

  it.each(['USD', 'eur', '', 'EURO', 'JPY'])('rejects unsupported currency %j', (currency) => {
    expectMoneyError(() => money(100, currency), 'UNSUPPORTED_CURRENCY');
  });
});

describe('arithmetic', () => {
  it('adds, subtracts and multiplies', () => {
    expect(add(eur(350), eur(120))).toEqual(eur(470));
    expect(subtract(eur(350), eur(120))).toEqual(eur(230));
    expect(multiply(eur(350), 3)).toEqual(eur(1050));
    expect(multiply(eur(350), 0)).toEqual(eur(0));
  });

  it('never mixes currencies', () => {
    const foreign = { amount: 100, currency: 'USD' } as unknown as ReturnType<typeof eur>;
    expectMoneyError(() => add(eur(100), foreign), 'CURRENCY_MISMATCH');
    expectMoneyError(() => subtract(eur(100), foreign), 'CURRENCY_MISMATCH');
    expect(equals(eur(100), foreign)).toBe(false);
  });

  it.each([-1, 1.5, Number.NaN])('rejects quantity %s', (quantity) => {
    expectMoneyError(() => multiply(eur(100), quantity), 'INVALID_QUANTITY');
  });

  it('refuses to produce an out-of-range result', () => {
    expectMoneyError(() => add(eur(MONEY_MAX_MINOR_UNITS), eur(1)), 'OUT_OF_RANGE');
    expectMoneyError(() => multiply(eur(MONEY_MAX_MINOR_UNITS), 2), 'OUT_OF_RANGE');
    expectMoneyError(
      () => multiply(eur(MONEY_MAX_MINOR_UNITS), Number.MAX_SAFE_INTEGER),
      'OUT_OF_RANGE',
    );
  });

  it('sum of an empty list is zero in the given currency', () => {
    expect(sum([], 'EUR')).toEqual(zero('EUR'));
  });

  it('property: sum equals the integer sum and is order-independent', () => {
    fc.assert(
      fc.property(fc.array(amountArb, { maxLength: 50 }), (amounts) => {
        const expected = amounts.reduce((acc, value) => acc + value, 0);
        const forward = sum(amounts.map(eur), 'EUR');
        const backward = sum([...amounts].reverse().map(eur), 'EUR');
        expect(forward.amount).toBe(expected);
        expect(backward.amount).toBe(expected);
      }),
    );
  });

  it('property: (a + b) - b = a', () => {
    fc.assert(
      fc.property(amountArb, amountArb, (a, b) => {
        expect(subtract(add(eur(a), eur(b)), eur(b))).toEqual(eur(a));
      }),
    );
  });

  it('property: addition is commutative and associative', () => {
    fc.assert(
      fc.property(amountArb, amountArb, amountArb, (a, b, c) => {
        expect(add(eur(a), eur(b))).toEqual(add(eur(b), eur(a)));
        expect(add(add(eur(a), eur(b)), eur(c))).toEqual(add(eur(a), add(eur(b), eur(c))));
      }),
    );
  });

  it('property: multiply equals repeated add', () => {
    fc.assert(
      fc.property(amountArb, fc.integer({ min: 0, max: 99 }), (amount, quantity) => {
        let repeated = zero('EUR');
        for (let i = 0; i < quantity; i += 1) repeated = add(repeated, eur(amount));
        expect(multiply(eur(amount), quantity)).toEqual(repeated);
      }),
    );
  });
});

describe('parseToMinorUnits()', () => {
  it.each([
    ['3,50', 350],
    ['3.50', 350],
    ['3,5', 350],
    ['3', 300],
    ['0', 0],
    ['0,05', 5],
    ['1.15', 115], // 1.15 * 100 === 114.99999999999999 in IEEE 754
    ['4.35', 435], // 4.35 * 100 === 434.99999999999994
    ['19,99', 1999],
    ['  12,00  ', 1200],
    ['0001,10', 110],
  ])('parses %j as %i', (input, expected) => {
    expect(parseToMinorUnits(input)).toBe(expected);
  });

  it.each([
    '',
    ' ',
    ',50',
    '3,',
    '3,505',
    '-3,50',
    '+3,50',
    '1.000,00',
    '1,000.00',
    '3 50',
    '3,50 €',
    '1e3',
    'abc',
    '0x10',
    '３,５０',
    '1234567890',
  ])('rejects %j', (input) => {
    expectMoneyError(() => parseToMinorUnits(input), 'INVALID_FORMAT');
  });

  it('rejects non-string input', () => {
    expectMoneyError(() => parseToMinorUnits(3.5 as unknown as string), 'INVALID_FORMAT');
  });

  it('rejects amounts above the supported range', () => {
    expectMoneyError(() => parseToMinorUnits('999999999,99'), 'OUT_OF_RANGE');
  });

  it('property: round-trips every amount written with two decimals', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 100_000_000 }), fc.boolean(), (minor, comma) => {
        const whole = Math.trunc(minor / 100);
        const fraction = String(minor % 100).padStart(2, '0');
        expect(parseToMinorUnits(`${whole}${comma ? ',' : '.'}${fraction}`)).toBe(minor);
      }),
    );
  });
});

describe('formatMoney()', () => {
  // hr-HR output contains a non-breaking space; normalise whitespace for comparison.
  const normalise = (text: string) => text.replace(/\s/g, ' ').replace('−', '-');

  it.each([
    [0, '0,00 €'],
    [5, '0,05 €'],
    [350, '3,50 €'],
    [115, '1,15 €'],
    [100000, '1.000,00 €'],
    [123456789, '1.234.567,89 €'],
    [-350, '-3,50 €'],
    [-5, '-0,05 €'],
  ])('formats %i minor units as %j', (amount, expected) => {
    expect(normalise(formatMoney(eur(amount)))).toBe(expected);
  });

  it('honours the locale', () => {
    expect(normalise(formatMoney(eur(123456), 'en-IE'))).toBe('€1,234.56');
  });

  it('property: the digits shown are exactly the digits of the amount', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: MONEY_MAX_MINOR_UNITS }), (amount) => {
        const digits = formatMoney(eur(amount)).replace(/\D/g, '');
        expect(Number.parseInt(digits, 10)).toBe(amount);
      }),
    );
  });
});

describe('taxFromGross()', () => {
  /** Exact rational reference: round-half-up of gross * rate / (10000 + rate) using BigInt. */
  function referenceTax(gross: number, rateBps: number): number {
    const numerator = BigInt(gross) * BigInt(rateBps);
    const denominator = BigInt(10_000 + rateBps);
    const quotient = numerator / denominator;
    const remainder = numerator % denominator;
    return Number(remainder * 2n >= denominator ? quotient + 1n : quotient);
  }

  it.each([
    [1000, 2500, 200], // 10.00 at 25 % -> 2.00 tax, 8.00 net
    [1250, 2500, 250],
    [350, 2500, 70],
    [113, 1300, 13],
    [105, 500, 5],
    [1, 2500, 0],
    [3, 2500, 1], // 0.6 rounds up
    [0, 2500, 0],
    [999, 0, 0],
  ])('gross %i at %i bps contains %i tax', (gross, rateBps, expectedTax) => {
    const result = taxFromGross(eur(gross), rateBps);
    expect(result.tax.amount).toBe(expectedTax);
    expect(result.net.amount).toBe(gross - expectedTax);
    expect(result.gross.amount).toBe(gross);
  });

  it('rounds exact halves up', () => {
    // 21 * 5000 / 15000 = 7 exactly; 3 * 5000 / 15000 = 1 exactly; 9 * 1/3... use a true half:
    // gross 3 at 10000 bps (100 %) -> 1.5 -> 2
    expect(taxFromGross(eur(3), 10_000).tax.amount).toBe(2);
    expect(taxFromGross(eur(1), 10_000).tax.amount).toBe(1); // 0.5 -> 1
  });

  it.each([-1, 1.5, 10_001, Number.NaN])('rejects rate %s', (rate) => {
    expectMoneyError(() => taxFromGross(eur(100), rate), 'INVALID_RATE');
  });

  it('rejects a negative gross amount', () => {
    expectMoneyError(() => taxFromGross(eur(-100), 2500), 'NEGATIVE_AMOUNT');
  });

  it('property: matches exact rational half-up rounding and net + tax = gross', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: MONEY_MAX_MINOR_UNITS }),
        fc.integer({ min: 0, max: 10_000 }),
        (gross, rateBps) => {
          const result = taxFromGross(eur(gross), rateBps);
          expect(result.tax.amount).toBe(referenceTax(gross, rateBps));
          expect(result.net.amount + result.tax.amount).toBe(gross);
          expect(result.tax.amount).toBeGreaterThanOrEqual(0);
          expect(result.net.amount).toBeGreaterThanOrEqual(0);
        },
      ),
      { numRuns: 2000 },
    );
  });
});

describe('averageMinorUnits', () => {
  it('rounds half up to a whole cent; nothing to average is null', () => {
    expect(averageMinorUnits(1000, 4)).toBe(250);
    expect(averageMinorUnits(1001, 2)).toBe(501); // 500.5 -> 501
    expect(averageMinorUnits(1001, 3)).toBe(334); // 333.67
    expect(averageMinorUnits(1000, 3)).toBe(333); // 333.33
    expect(averageMinorUnits(0, 5)).toBe(0);
    expect(averageMinorUnits(0, 0)).toBeNull();
  });

  it('matches exact rational half-up rounding (BigInt reference)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2_000_000_000_000 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        (total, count) => {
          const t = BigInt(total);
          const c = BigInt(count);
          const expected = Number((2n * t + c) / (2n * c));
          expect(averageMinorUnits(total, count)).toBe(expected);
        },
      ),
    );
  });

  it('refuses what is not a non-negative safe integer', () => {
    for (const [total, count] of [
      [-1, 1],
      [1.5, 1],
      [1, -1],
      [1, 0.5],
      [Number.MAX_SAFE_INTEGER, 1],
    ] as const) {
      expect(() => averageMinorUnits(total, count)).toThrow(MoneyError);
    }
  });
});
