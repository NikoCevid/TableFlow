import { UI_LOCALES, type UiLocale, isUiLocale } from '@tableflow/types';

/** The languages of the interface (A-216). The menu's texts may carry more (SUPPORTED_LOCALES). */
export const LOCALES = UI_LOCALES;
export type Locale = UiLocale;
export const DEFAULT_LOCALE: Locale = 'hr';
/** Venues are in Croatia; times are shown in the venue's zone. */
export const DEFAULT_TIME_ZONE = 'Europe/Zagreb';

/** A value from outside (a cookie, a header, a context) as a language we have; Croatian otherwise. */
export const toLocale = (value: unknown): Locale => (isUiLocale(value) ? value : DEFAULT_LOCALE);

/** Every language by its own name, in the order of the menu. */
export const LOCALE_NAMES: Readonly<Record<Locale, string>> = { hr: 'Hrvatski', en: 'English' };
