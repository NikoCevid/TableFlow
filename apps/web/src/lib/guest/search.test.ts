import { describe, expect, it } from 'vitest';
import type { GuestMenu } from '../api.ts';
import { fold, searchMenu } from './search.ts';

const product = (id: string, hr: string, description: string | null, en?: string) => ({
  id,
  name: en === undefined ? { hr } : { hr, en },
  description: description === null ? null : { hr: description },
  priceGross: 200,
  basePriceGross: null,
  basePriceDate: null,
  imagePath: null,
  available: true,
  modifierGroups: [],
});

const menu: GuestMenu = {
  currency: 'EUR',
  categories: [
    {
      id: 'c1',
      name: { hr: 'Kava' },
      products: [
        product('p1', 'Vruća čokolada', 'S tučenim vrhnjem', 'Hot chocolate'),
        product('p2', 'Espresso', null),
        product('p3', 'Bijela kava', 'Espresso s puno mlijeka'),
      ],
    },
    {
      id: 'c2',
      name: { hr: 'Sokovi' },
      products: [product('p4', 'Cijeđena naranča', 'Svježe cijeđena')],
    },
  ],
};

const names = (query: string, locale: 'hr' | 'en' = 'hr') =>
  searchMenu(menu, query, locale).map((hit) => hit.product.id);

describe('menu search in the browser', () => {
  it('ignores case and diacritics, đ included', () => {
    expect(fold('  Čokolada  ĐAK  Šljiva ')).toBe('cokolada dak sljiva');
    expect(names('cokolada')).toEqual(['p1']);
    expect(names('ČOKOLADA')).toEqual(['p1']);
    expect(names('cijedena')).toEqual(['p4']);
    expect(names('naranca')).toEqual(['p4']);
  });

  it('looks in the name and the description; every word must appear', () => {
    expect(names('espresso')).toEqual(['p2', 'p3']);
    expect(names('espresso mlijeka')).toEqual(['p3']);
    expect(names('vrhnje')).toEqual(['p1']);
  });

  it("finds in the guest's language and in Croatian", () => {
    expect(names('chocolate', 'en')).toEqual(['p1']);
    expect(names('cokolada', 'en')).toEqual(['p1']);
  });

  it('nothing typed, or nothing that matches, finds nothing', () => {
    expect(names('   ')).toEqual([]);
    expect(names('pizza')).toEqual([]);
  });

  it('says which category each hit is in', () => {
    expect(searchMenu(menu, 'naranca', 'hr')[0]?.categoryId).toBe('c2');
  });
});
