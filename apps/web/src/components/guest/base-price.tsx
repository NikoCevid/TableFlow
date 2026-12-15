'use client';

import { useTranslations } from 'next-intl';
import type { GuestProduct } from '../../lib/api.ts';
import { useFormat } from '../../lib/use-format.ts';

/**
 * "Cijena na 10. 9. 2026.: 2,80 €" under a product's price (A-225), also when
 * both are the same. Only the date and the amount: the guest reads no term of
 * the trade. Nothing for a product without one. Never in the basket or on an
 * order: it is no part of either.
 */
export function BasePrice({
  product,
  currency,
}: {
  readonly product: Pick<GuestProduct, 'basePriceGross' | 'basePriceDate'>;
  readonly currency: string;
}) {
  const t = useTranslations('guest.menu');
  const { displayDay, displayMoney } = useFormat();
  if (product.basePriceGross === null || product.basePriceDate === null) return null;
  return (
    <span className="base-price" data-testid="base-price">
      {t('priceOn', {
        date: displayDay(product.basePriceDate),
        amount: displayMoney(product.basePriceGross, currency),
      })}
    </span>
  );
}
