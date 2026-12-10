import { MoneyError, parseToMinorUnits } from '@tableflow/shared';
import type { Locale } from '../../i18n/locales.ts';

/**
 * Prices are typed as text ("3,50" or "3.50") and become integer minor units
 * through the shared parser: never through floating point.
 */
export function parsePrice(input: string): number | null {
  try {
    return parseToMinorUnits(input);
  } catch (error) {
    if (error instanceof MoneyError) return null;
    throw error;
  }
}

/** Minor units as an input value (350 -> "3,50", in English "3.50"), integer arithmetic only. */
export function priceInput(minor: number, locale: Locale): string {
  const sign = minor < 0 ? '-' : '';
  const absolute = Math.abs(minor);
  const whole = Math.trunc(absolute / 100);
  const cents = String(absolute % 100).padStart(2, '0');
  return `${sign}${String(whole)}${locale === 'en' ? '.' : ','}${cents}`;
}
