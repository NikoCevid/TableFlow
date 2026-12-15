import { describe, expect, it } from 'vitest';
import { ofAnotherDay, readBasePrice, withoutBasePrice } from './base-price.ts';

const none = { id: 'none', basePriceGross: null, basePriceDate: null };
const onTheDay = { id: 'on', basePriceGross: 280, basePriceDate: '2026-09-10' };
const later = { id: 'later', basePriceGross: 300, basePriceDate: '2026-11-20' };
const free = { id: 'free', basePriceGross: 0, basePriceDate: '2026-09-10' };
const all = [none, onTheDay, later, free];

describe('base prices in the administration (A-225)', () => {
  it('counts the products without one; 0 is a base price', () => {
    expect(withoutBasePrice(all)).toEqual([none]);
  });
  it('lists the ones of another day than the reference date, never the ones without', () => {
    expect(ofAnotherDay(all, '2026-09-10')).toEqual([later]);
    expect(ofAnotherDay(all, '2025-05-02')).toEqual([onTheDay, later, free]);
  });
  it('reads what was typed: a comma or a point, and an empty price removes it', () => {
    const value = { basePriceGross: 280, basePriceDate: '2026-09-10' };
    expect(readBasePrice('2,80', '2026-09-10')).toEqual({ ok: true, value });
    expect(readBasePrice('2.8', '2026-09-10')).toEqual({ ok: true, value });
    expect(readBasePrice(' ', '2026-09-10')).toEqual({
      ok: true,
      value: { basePriceGross: null, basePriceDate: null },
    });
    expect(readBasePrice('abc', '2026-09-10')).toEqual({
      ok: false,
      errors: { basePriceGross: 'price' },
    });
    expect(readBasePrice('2,80', '')).toEqual({
      ok: false,
      errors: { basePriceDate: 'required' },
    });
  });
});
