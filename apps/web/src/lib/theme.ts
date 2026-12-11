import { surfaceOf, type Surface } from '../i18n/choose-locale.ts';

/**
 * Night mode (A-222). The colours live in packages/ui/src/tokens.css, under
 * `data-theme` on <html>; here is which theme a page has and where a choice is
 * kept. The server writes the attribute from the cookie, so a page is never
 * drawn in the wrong colours first; "auto" is decided by CSS alone.
 */
export const THEMES = ['auto', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

/**
 * Functional cookies: one of three words and nothing else. The guest's and the
 * staff's are apart, as with the language. The staff's belongs to the DEVICE, not
 * to the account: the tablet behind the bar is shared.
 */
export const THEME_COOKIES: Readonly<Record<Surface, string>> = {
  guest: 'tf_theme',
  staff: 'tf_staff_theme',
};
export const THEME_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;

/** Set by src/proxy.ts for the root layout (over anything the client sent). */
export const THEME_HEADER = 'x-tf-theme';

/** The staff's pages with a night mode: the board, the plan, and the owner's live plan. */
const STAFF_DARK_PAGES = /^\/venues\/[^/]+\/(orders|floor-plan|admin\/live)\/?$/;

/** Whose choice decides a page's theme; null: the page is always light (administration). */
export function themeSurfaceOf(pathname: string): Surface | null {
  const surface = surfaceOf(pathname);
  return surface === 'guest' || STAFF_DARK_PAGES.test(pathname) ? surface : null;
}

export function isTheme(value: unknown): value is Theme {
  return THEMES.some((theme) => theme === value);
}

/** The theme of one page: what was chosen, else the device's own setting. */
export function chooseTheme(pathname: string, cookie: (name: string) => string | undefined): Theme {
  const surface = themeSurfaceOf(pathname);
  if (surface === null) return 'light';
  const chosen = cookie(THEME_COOKIES[surface]);
  return isTheme(chosen) ? chosen : 'auto';
}

/** The `document.cookie` assignment that remembers a choice. */
export function themeCookie(surface: Surface, theme: Theme, https: boolean): string {
  return `${THEME_COOKIES[surface]}=${theme}; Path=/; Max-Age=${String(THEME_COOKIE_MAX_AGE)}; SameSite=Lax${https ? '; Secure' : ''}`;
}

/** One cookie out of `document.cookie`. */
export function readCookie(cookies: string, name: string): string | undefined {
  return cookies
    .split('; ')
    .find((cookie) => cookie.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}
