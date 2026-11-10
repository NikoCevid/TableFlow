import type { Locale } from '@tableflow/types';
import type { GuestMenu, GuestProduct } from '../api.ts';
import { localized } from './text.ts';

/**
 * Searching the menu the guest already has (A-191, phase b): in the browser,
 * nothing is sent. Case and diacritics do not matter ("cokolada" finds
 * "Čokolada", "cijedena" finds "Cijeđena"); every word typed must appear in the
 * product's name or description, in the guest's language or Croatian.
 */
export function fold(text: string): string {
  return (
    text
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      // Letters that do not decompose into a base letter and a mark.
      .replace(/[đĐ]/g, 'd')
      .replace(/[łŁ]/g, 'l')
      .replace(/[øØ]/g, 'o')
      .replace(/ß/g, 'ss')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim()
  );
}

export interface SearchHit {
  readonly product: GuestProduct;
  readonly categoryId: string;
}

export function searchMenu(menu: GuestMenu, query: string, locale: Locale): SearchHit[] {
  const words = fold(query).split(' ').filter(Boolean);
  if (words.length === 0) return [];
  const hits: SearchHit[] = [];
  for (const category of menu.categories) {
    for (const product of category.products) {
      const haystack = fold(
        [
          localized(product.name, locale),
          localized(product.name, 'hr'),
          product.description === null ? '' : localized(product.description, locale),
          product.description === null ? '' : localized(product.description, 'hr'),
        ].join(' '),
      );
      if (words.every((word) => haystack.includes(word))) {
        hits.push({ product, categoryId: category.id });
      }
    }
  }
  return hits;
}
