'use client';

import { useLocale } from 'next-intl';
import { useMemo } from 'react';
import { toLocale } from '../i18n/locales.ts';
import { displayDateTime, displayDay, displayMoney, displayTime } from './format.ts';

/** The formatters of lib/format.ts in the page's language (A-216). */
export function useFormat() {
  const locale = toLocale(useLocale());
  return useMemo(
    () => ({
      displayMoney: (amount: number, currency: string) => displayMoney(amount, currency, locale),
      displayTime: (iso: string, timeZone: string) => displayTime(iso, timeZone, locale),
      displayDateTime: (iso: string, timeZone: string) => displayDateTime(iso, timeZone, locale),
      displayDay: (day: string) => displayDay(day, locale),
    }),
    [locale],
  );
}
