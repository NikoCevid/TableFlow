import { formatMoney, money } from '@tableflow/shared';
import type { Locale } from '../i18n/locales.ts';

/**
 * Amounts, dates and times as the reader's language writes them (A-216).
 * English is the British form: the day comes first, as everywhere in Europe,
 * and the month is in letters, so 10/12 is never read as October. Components
 * use them through useFormat(), which knows the language.
 */
const INTL_LOCALE: Readonly<Record<Locale, string>> = { hr: 'hr-HR', en: 'en-GB' };

/** Display only. An amount the client cannot format is shown raw rather than guessed. */
export function displayMoney(amount: number, currency: string, locale: Locale): string {
  try {
    return formatMoney(money(amount, currency), INTL_LOCALE[locale]);
  } catch {
    return `${String(amount)} (${currency})`;
  }
}

function inZone(
  date: Date,
  timeZone: string,
  locale: Locale,
  options: Intl.DateTimeFormatOptions,
): string {
  try {
    return new Intl.DateTimeFormat(INTL_LOCALE[locale], { ...options, timeZone }).format(date);
  } catch {
    return new Intl.DateTimeFormat(INTL_LOCALE[locale], options).format(date);
  }
}

const TIME: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };
const dateParts = (locale: Locale): Intl.DateTimeFormatOptions => ({
  day: 'numeric',
  month: locale === 'en' ? 'short' : 'numeric',
  year: 'numeric',
});

export function displayTime(iso: string, timeZone: string, locale: Locale): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : inZone(date, timeZone, locale, TIME);
}

/** Date and time in the venue's zone: "25. 10. 2026. 01:05", "25 Oct 2026, 01:05". */
export function displayDateTime(iso: string, timeZone: string, locale: Locale): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ''
    : inZone(date, timeZone, locale, { ...dateParts(locale), ...TIME });
}

/**
 * A calendar day without a time ("2026-10-25", a business day): "25. 10. 2026.",
 * "25 Oct 2026". Two things Intl decides by its own data, whatever the options
 * say, are set right here, the same in every browser and on the server: the
 * Croatian day and month have no leading zero ("2. 5. 2025."), and the English
 * month has three letters ("10 Sep 2026", not "Sept"). Its spaces do not break:
 * a date is never split over two lines of a narrow phone.
 */
export function displayDay(day: string, locale: Locale): string {
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return day;
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], { ...dateParts(locale), timeZone: 'UTC' })
    .formatToParts(date)
    .map((part) =>
      part.type === 'literal'
        ? part.value.replaceAll(' ', '\u00a0')
        : part.value.replace(/^0|(?<=^Sep)t$/, ''),
    )
    .join('');
}
