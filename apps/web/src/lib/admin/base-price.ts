import type { ProductView } from '../api.ts';
import type { FieldErrors } from './form.ts';
import { parsePrice } from './money-input.ts';

/** A product's base price (A-225) as the admin pages handle it; both null: none. */
export type BasePriceValue = Pick<ProductView, 'basePriceGross' | 'basePriceDate'>;

/**
 * Products the guest sees without a base price: what the warning counts and
 * "?filter=missing" lists (A-225 B). Hidden ones are not counted: a product
 * that is not active, or whose category is not. Deleted ones are never here.
 */
export function withoutBasePrice<
  T extends BasePriceValue & Pick<ProductView, 'active' | 'categoryId'>,
>(
  products: readonly T[],
  categories: readonly { readonly id: string; readonly active: boolean }[],
): T[] {
  const shown = new Set(categories.filter((category) => category.active).map((c) => c.id));
  return products.filter(
    (product) => product.basePriceGross === null && product.active && shown.has(product.categoryId),
  );
}

/** Products whose base price is of another day than the venue's reference date. */
export function ofAnotherDay<T extends BasePriceValue>(
  products: readonly T[],
  referenceDate: string,
): T[] {
  return products.filter(
    (product) => product.basePriceDate !== null && product.basePriceDate !== referenceDate,
  );
}

/**
 * The two fields as typed. An empty price means no base price, whatever the
 * date says (it is filled in beforehand); a price needs its date.
 */
export function readBasePrice(
  price: string,
  date: string,
):
  | { readonly ok: true; readonly value: BasePriceValue }
  | { readonly ok: false; readonly errors: FieldErrors } {
  if (price.trim() === '') {
    return { ok: true, value: { basePriceGross: null, basePriceDate: null } };
  }
  const gross = parsePrice(price);
  if (gross === null) return { ok: false, errors: { basePriceGross: 'price' } };
  if (date === '') return { ok: false, errors: { basePriceDate: 'required' } };
  return { ok: true, value: { basePriceGross: gross, basePriceDate: date } };
}
