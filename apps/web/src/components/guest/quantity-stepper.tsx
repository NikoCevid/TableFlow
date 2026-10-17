'use client';

import { ORDER_LIMITS } from '@tableflow/shared';
import { Button } from '@tableflow/ui';
import { useTranslations } from 'next-intl';

/** − n + with 44 px targets; the value is announced as it changes. */
export function QuantityStepper({
  value,
  min = 1,
  labelledBy,
  disabled = false,
  onChange,
}: {
  readonly value: number;
  readonly min?: number;
  readonly labelledBy: string;
  readonly disabled?: boolean;
  readonly onChange: (value: number) => void;
}) {
  const t = useTranslations('guest.product');
  return (
    <div className="quantity" role="group" aria-labelledby={labelledBy}>
      <Button
        variant="secondary"
        aria-label={t('decrease')}
        disabled={disabled || value <= min}
        onClick={() => {
          onChange(value - 1);
        }}
      >
        −
      </Button>
      <output aria-live="polite">{value}</output>
      <Button
        variant="secondary"
        aria-label={t('increase')}
        disabled={disabled || value >= ORDER_LIMITS.maxQuantity}
        onClick={() => {
          onChange(value + 1);
        }}
      >
        +
      </Button>
    </div>
  );
}
