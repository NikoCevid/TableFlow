'use client';

import { TextField } from '@tableflow/ui';
import { useLocale, useTranslations } from 'next-intl';
import { toLocale } from '../../i18n/locales.ts';
import type { BasePriceValue } from '../../lib/admin/base-price.ts';
import { priceInput } from '../../lib/admin/money-input.ts';

/** "Bazna cijena" and its date (A-225), in the product's form and in its own dialog. */
export function BasePriceFields({
  product,
  referenceDate,
  hint,
  fieldError,
}: {
  readonly product: BasePriceValue | null;
  readonly referenceDate: string;
  readonly hint: string;
  readonly fieldError: (field: string) => string | undefined;
}) {
  const t = useTranslations('admin.basePrice');
  const locale = toLocale(useLocale());
  const gross = product?.basePriceGross ?? null;
  return (
    <fieldset className="choice-group tf-stack" data-testid="base-price-fields">
      <legend>{t('title')}</legend>
      <p className="muted">{hint}</p>
      <div className="form-grid">
        <TextField
          label={t('price')}
          name="basePrice"
          inputMode="decimal"
          defaultValue={gross === null ? '' : priceInput(gross, locale)}
          error={fieldError('basePriceGross')}
        />
        <TextField
          label={t('date')}
          name="basePriceDate"
          type="date"
          defaultValue={product?.basePriceDate ?? referenceDate}
          error={fieldError('basePriceDate')}
        />
      </div>
    </fieldset>
  );
}
