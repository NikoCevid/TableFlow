/** Croatian first; the structure is ready for more (en, de, it). */
export const LOCALES = ['hr'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'hr';
/** Venues are in Croatia; times are shown in the venue's zone. */
export const DEFAULT_TIME_ZONE = 'Europe/Zagreb';
