import { isUiLocale } from '@tableflow/types';
import { DEFAULT_LOCALE, type Locale } from './locales.ts';

/**
 * Which language a page is in (A-216). The URL never says it: the codes on
 * the tables are printed and links are shared between people, so a page has
 * one address and the language belongs to who reads it.
 */

/** Guests and staff choose on their own: a waiter's tablet may also be a guest's phone. */
export type Surface = 'guest' | 'staff';

/** Functional cookies: they hold "hr" or "en" and nothing else, and follow nobody. */
export const LOCALE_COOKIES: Readonly<Record<Surface, string>> = {
  guest: 'tf_lang',
  staff: 'tf_staff_lang',
};
export const LOCALE_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;

/** Set by src/proxy.ts for src/i18n/request.ts (over anything the client sent). */
export const LOCALE_HEADER = 'x-tf-locale';

/** The staff's pages; every other page (also one that does not exist) is a guest's. */
const STAFF_PATHS = [
  '/account',
  '/forgot-password',
  '/invitation',
  '/login',
  '/mfa',
  '/platform',
  '/reset-password',
  '/venues',
];

export function surfaceOf(pathname: string): Surface {
  const staff =
    pathname === '/' ||
    STAFF_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
  return staff ? 'staff' : 'guest';
}

/**
 * The guest's language from the browser's list, in the order of its weights:
 * the first that we have. A browser with no language of ours reads English;
 * only one that names no language at all gets Croatian.
 */
export function browserLocale(acceptLanguage: string | null): Locale {
  const wanted = (acceptLanguage ?? '')
    .split(',')
    .map((part, index) => {
      const [tag = '', ...parameters] = part.trim().toLowerCase().split(';');
      const q = parameters.map((p) => /^\s*q=([0-9.]+)\s*$/.exec(p)?.[1]).find((v) => v);
      const weight = q === undefined ? 1 : Number(q);
      return { language: tag.split('-')[0] ?? '', weight, index };
    })
    .filter((entry) => /^[a-z]+$/.test(entry.language) && entry.weight > 0)
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  if (wanted.length === 0) return DEFAULT_LOCALE;
  return wanted.map((entry) => entry.language).find(isUiLocale) ?? 'en';
}

/** The language of one request: what was chosen, else the browser's (a guest) or Croatian (staff). */
export function chooseLocale(request: {
  readonly pathname: string;
  readonly cookie: (name: string) => string | undefined;
  readonly acceptLanguage: string | null;
}): Locale {
  const surface = surfaceOf(request.pathname);
  const chosen = request.cookie(LOCALE_COOKIES[surface]);
  if (isUiLocale(chosen)) return chosen;
  return surface === 'staff' ? DEFAULT_LOCALE : browserLocale(request.acceptLanguage);
}

/** The `document.cookie` assignment that remembers a choice. */
export function localeCookie(surface: Surface, locale: Locale, https: boolean): string {
  return `${LOCALE_COOKIES[surface]}=${locale}; Path=/; Max-Age=${String(LOCALE_COOKIE_MAX_AGE)}; SameSite=Lax${https ? '; Secure' : ''}`;
}
