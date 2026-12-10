import { describe, expect, it } from 'vitest';
import { offerSections } from './board-offer.ts';

const menu = {
  categories: [
    { id: 'c1', name: { hr: 'Pića' } },
    { id: 'c2', name: { hr: 'Jela' } },
    { id: 'c3', name: { hr: 'Prazno' } },
  ],
  products: [
    { id: 'p1', categoryId: 'c1', name: { hr: 'Coca-Cola' }, active: true, available: false },
    { id: 'p2', categoryId: 'c1', name: { hr: 'Skriveno' }, active: false, available: true },
    { id: 'p3', categoryId: 'c2', name: { hr: 'Ćevapi' }, active: true, available: true },
    { id: 'p4', categoryId: 'c2', name: { hr: 'Đuveč' }, active: true, available: true },
  ],
};

const names = (query: string) =>
  offerSections(menu, query, 'hr').map((section) => [
    section.name,
    section.products.map((product) => product.name),
  ]);

describe('offerSections', () => {
  it('lists what is on offer by category, also what is sold out', () => {
    expect(names('')).toEqual([
      ['Pića', ['Coca-Cola']],
      ['Jela', ['Ćevapi', 'Đuveč']],
    ]);
    expect(offerSections(menu, '', 'hr')[0]?.products[0]?.available).toBe(false);
  });

  it('finds by name, ignoring case and diacritics, and drops what is left empty', () => {
    expect(names('COCA')).toEqual([['Pića', ['Coca-Cola']]]);
    expect(names('cevapi')).toEqual([['Jela', ['Ćevapi']]]);
    expect(names('duvec')).toEqual([['Jela', ['Đuveč']]]);
    expect(names('  ćev ')).toEqual([['Jela', ['Ćevapi']]]);
    expect(names('pizza')).toEqual([]);
  });

  it('in English: the English name, the Croatian one where there is none, found by either (A-216)', () => {
    const bilingual = {
      categories: [{ id: 'c', name: { hr: 'Pića', en: 'Drinks' } }],
      products: [
        { id: '1', categoryId: 'c', name: { hr: 'Čaj', en: 'Tea' }, active: true, available: true },
        { id: '2', categoryId: 'c', name: { hr: 'Gemišt' }, active: true, available: true },
      ],
    };
    const english = (query: string) =>
      offerSections(bilingual, query, 'en').map((s) => [s.name, s.products.map((p) => p.name)]);
    expect(english('')).toEqual([['Drinks', ['Tea', 'Gemišt']]]);
    expect(english('tea')).toEqual([['Drinks', ['Tea']]]);
    expect(english('caj')).toEqual([['Drinks', ['Tea']]]);
  });
});
