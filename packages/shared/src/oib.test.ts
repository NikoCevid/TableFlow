import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isValidOib, oibCheckDigit } from './oib.ts';

/**
 * Independent reference: ISO 7064 MOD 11,10 written in its "pure" recursive
 * form, P(j+1) = ((P(j) + a(n-j+1)) mod 10 || 10) * 2 mod 11, validating the
 * whole 11-digit string by requiring the final value to be congruent to 1.
 */
function referenceIsValid(oib: string): boolean {
  let product = 10;
  for (let i = 0; i < 10; i += 1) {
    let sum = (Number(oib[i]) + product) % 10;
    if (sum === 0) sum = 10;
    product = (sum * 2) % 11;
  }
  return (product + Number(oib[10])) % 10 === 1;
}

describe('isValidOib()', () => {
  // Publicly listed OIBs of Croatian institutions and companies (public register data).
  it.each(['18683136487', '81793146560', '92963223473', '27759560625'])(
    'accepts the published OIB %s',
    (oib) => {
      expect(isValidOib(oib)).toBe(true);
      expect(referenceIsValid(oib)).toBe(true);
    },
  );

  it('rejects a wrong check digit for every other final digit', () => {
    const valid = '18683136487';
    for (let digit = 0; digit <= 9; digit += 1) {
      const candidate = valid.slice(0, 10) + String(digit);
      expect(isValidOib(candidate)).toBe(candidate === valid);
    }
  });

  it('rejects a single altered digit anywhere in the number', () => {
    const valid = '81793146560';
    for (let position = 0; position < 10; position += 1) {
      const original = Number(valid[position]);
      const altered =
        valid.slice(0, position) + String((original + 1) % 10) + valid.slice(position + 1);
      expect(isValidOib(altered)).toBe(false);
    }
  });

  it.each([
    '',
    '1868313648',
    '186831364870',
    '1868313648a',
    ' 18683136487',
    '18683136487 ',
    '18683-136487',
    '１８６８３１３６４８７',
    '00000000000',
  ])('rejects malformed or invalid value %j', (value) => {
    expect(isValidOib(value)).toBe(false);
  });

  it.each([null, undefined, 18683136487, {}, ['18683136487']])('rejects non-string %j', (value) => {
    expect(isValidOib(value)).toBe(false);
  });

  it('property: exactly one check digit is valid for any ten digits, and it is the computed one', () => {
    const tenDigits = fc.stringMatching(/^[0-9]{10}$/);
    fc.assert(
      fc.property(tenDigits, (prefix) => {
        const check = oibCheckDigit(prefix);
        expect(check).toBeGreaterThanOrEqual(0);
        expect(check).toBeLessThanOrEqual(9);
        const accepted = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].filter((d) =>
          isValidOib(prefix + String(d)),
        );
        expect(accepted).toEqual([check]);
      }),
    );
  });

  it('property: agrees with the independent reference implementation', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[0-9]{11}$/), (candidate) => {
        expect(isValidOib(candidate)).toBe(referenceIsValid(candidate));
      }),
      { numRuns: 2000 },
    );
  });

  it('oibCheckDigit rejects input that is not ten digits', () => {
    expect(() => oibCheckDigit('123')).toThrow(RangeError);
    expect(() => oibCheckDigit('12345678901')).toThrow(RangeError);
  });
});
