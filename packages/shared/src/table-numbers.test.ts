import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_TABLES_PER_BATCH,
  TABLE_NUMBER_MAX_LENGTH,
  nextTableNumber,
  tableNumberRange,
} from './table-numbers.ts';

describe('nextTableNumber (A-212)', () => {
  it.each([
    ['05', '06'],
    ['9', '10'],
    ['09', '10'],
    ['99', '100'],
    ['A3', 'A4'],
    ['T09', 'T10'],
    ['Šank 1', 'Šank 2'],
    ['Šank', 'Šank 2'],
    ['1-9', '1-10'],
  ])('keeps the format: %s → %s', (last, next) => {
    expect(nextTableNumber(last, [last])).toBe(next);
  });

  it('takes the first free number when the next one exists', () => {
    expect(nextTableNumber('05', ['05', '06', '07', '09'])).toBe('08');
    expect(nextTableNumber('A3', ['A3', 'A4'])).toBe('A5');
  });

  it('starts at 1 (or the first free one) when there is no table yet', () => {
    expect(nextTableNumber(null, [])).toBe('1');
    expect(nextTableNumber(null, ['1', '2'])).toBe('3');
  });

  it('gives up rather than make a number longer than allowed', () => {
    const last = '9'.repeat(TABLE_NUMBER_MAX_LENGTH);
    expect(nextTableNumber(last, [last])).toBeNull();
  });

  it('property: the answer is new, fits and keeps the text before the digits', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Z]{0,2}$/),
        fc.integer({ min: 0, max: 500 }),
        fc.array(fc.integer({ min: 0, max: 600 }), { maxLength: 40 }),
        (prefix, n, others) => {
          const last = `${prefix}${String(n)}`;
          const taken = [last, ...others.map((o) => `${prefix}${String(o)}`)];
          const next = nextTableNumber(last, taken);
          expect(next).not.toBeNull();
          expect(taken).not.toContain(next);
          expect(next?.startsWith(prefix)).toBe(true);
          expect(Number((next ?? '').slice(prefix.length))).toBeGreaterThan(n);
        },
      ),
    );
  });
});

describe('tableNumberRange (A-212)', () => {
  it('lists the numbers in the format of the first', () => {
    expect(tableNumberRange('1', '10')).toEqual({
      ok: true,
      numbers: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
    });
    expect(tableNumberRange('08', '11')).toEqual({ ok: true, numbers: ['08', '09', '10', '11'] });
    expect(tableNumberRange('A1', 'A3')).toEqual({ ok: true, numbers: ['A1', 'A2', 'A3'] });
    expect(tableNumberRange('5', '5')).toEqual({ ok: true, numbers: ['5'] });
  });

  it.each([
    ['A1', 'B3', 'format'],
    ['Šank', 'Šank 3', 'format'],
    ['10', '1', 'order'],
    ['1', String(MAX_TABLES_PER_BATCH + 1), 'too_many'],
  ])('refuses %s–%s (%s)', (from, to, problem) => {
    expect(tableNumberRange(from, to)).toEqual({ ok: false, problem });
  });

  it('allows exactly the batch limit', () => {
    const range = tableNumberRange('1', String(MAX_TABLES_PER_BATCH));
    expect(range.ok && range.numbers.length).toBe(MAX_TABLES_PER_BATCH);
  });
});
