'use client';

import { type Locale, SUPPORTED_LOCALES } from '@tableflow/types';
import { useLocale } from 'next-intl';

/** The guest's language as a menu locale (Croatian when the UI language has no menu texts). */
export function useMenuLocale(): Locale {
  const locale = useLocale();
  return (SUPPORTED_LOCALES as readonly string[]).includes(locale) ? (locale as Locale) : 'hr';
}
