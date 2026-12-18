import { describe, expect, it } from 'vitest';
import { automaticBasePrice, calendarDay } from './base-price.ts';

describe('calendarDay()', () => {
  it('is the day on the wall clock of the venue, not in UTC', () => {
    expect(calendarDay(new Date('2026-12-15T22:59:59Z'), 'Europe/Zagreb')).toBe('2026-12-15');
    expect(calendarDay(new Date('2026-12-15T23:00:00Z'), 'Europe/Zagreb')).toBe('2026-12-16');
    // Summer time: two hours ahead.
    expect(calendarDay(new Date('2026-07-01T22:00:00Z'), 'Europe/Zagreb')).toBe('2026-07-02');
  });
});

describe('automaticBasePrice()', () => {
  const product = {
    priceGross: 290,
    introducedOn: '2026-12-16',
    referenceDate: '2026-09-10',
    today: '2026-12-16',
  };
  it('a product introduced on the reference date or after it: its price, today', () => {
    expect(automaticBasePrice(product)).toEqual({ gross: 290, date: '2026-12-16' });
    expect(automaticBasePrice({ ...product, introducedOn: '2026-09-11' })).toEqual({
      gross: 290,
      date: '2026-12-16',
    });
  });
  it('on the reference date itself too (A-225 B)', () => {
    expect(
      automaticBasePrice({ ...product, introducedOn: '2026-09-10', today: '2026-09-10' }),
    ).toEqual({ gross: 290, date: '2026-09-10' });
  });
  it('nothing before the reference date: entered by hand', () => {
    expect(automaticBasePrice({ ...product, introducedOn: '2026-09-09' })).toBeNull();
    expect(automaticBasePrice({ ...product, introducedOn: '2026-01-01' })).toBeNull();
  });
  it('nothing without a price: 0 is "not priced yet", never a base price', () => {
    expect(automaticBasePrice({ ...product, priceGross: 0 })).toBeNull();
  });
});
