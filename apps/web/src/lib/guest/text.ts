import type { I18nText, Locale } from '@tableflow/types';

/** Text in the guest's language, falling back to Croatian (always present). */
export function localized(text: I18nText, locale: Locale): string {
  const value = text[locale];
  return typeof value === 'string' && value.trim() !== '' ? value : text.hr;
}

/**
 * The name on an order, as it was when the order was placed, in the reader's
 * language (A-216). An order from before the menu's languages were kept has
 * the Croatian name only.
 */
export function snapshotName(name: string, i18n: I18nText | null, locale: Locale): string {
  return i18n === null ? name : localized(i18n, locale);
}
