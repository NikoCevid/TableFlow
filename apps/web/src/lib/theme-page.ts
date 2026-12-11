import { THEME } from '@tableflow/ui/theme';
import type { Surface } from '../i18n/choose-locale.ts';
import { type Theme, chooseTheme, isTheme, readCookie, themeCookie } from './theme.ts';

/** The theme of the page in this browser: the attribute, the browser's bar, the cookie. */

const listeners = new Set<() => void>();
const darkDevice = () => window.matchMedia('(prefers-color-scheme: dark)');

export function shownTheme(): Theme {
  const theme = document.documentElement.dataset.theme;
  return isTheme(theme) ? theme : 'light';
}

function show(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  const dark = theme === 'dark' || (theme === 'auto' && darkDevice().matches);
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
    meta.setAttribute('content', dark ? THEME.browserBarDark : THEME.browserBar);
  }
  for (const listener of listeners) listener();
}

/** Puts on the theme this page has by what was chosen before. */
export function applyTheme(pathname: string): void {
  show(chooseTheme(pathname, (name) => readCookie(document.cookie, name)));
}

/** Remembers a choice on this device and shows it at once. */
export function rememberTheme(surface: Surface, theme: Theme): void {
  document.cookie = themeCookie(surface, theme, window.location.protocol === 'https:');
  show(theme);
}

/** For useSyncExternalStore: any change of the shown theme. */
export function onThemeChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The device went dark or light (in the evening, by itself). */
export function onDeviceThemeChange(listener: () => void): () => void {
  const query = darkDevice();
  query.addEventListener('change', listener);
  return () => {
    query.removeEventListener('change', listener);
  };
}
