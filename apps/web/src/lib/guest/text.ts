import type { I18nText, Locale } from '@tableflow/types';

/** Text in the guest's language, falling back to Croatian (always present). */
export function localized(text: I18nText, locale: Locale): string {
  const value = text[locale];
  return typeof value === 'string' && value.trim() !== '' ? value : text.hr;
}
