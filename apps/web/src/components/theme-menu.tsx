'use client';

import { Icon, type IconName } from '@tableflow/ui';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useLayoutEffect, useSyncExternalStore } from 'react';
import {
  applyTheme,
  onDeviceThemeChange,
  onThemeChange,
  rememberTheme,
  shownTheme,
} from '../lib/theme-page.ts';
import { THEMES, type Theme, themeSurfaceOf } from '../lib/theme.ts';
import { HeaderMenu } from './header-menu.tsx';

const ICONS: Readonly<Record<Theme, IconName>> = {
  auto: 'theme-auto',
  light: 'theme-light',
  dark: 'theme-dark',
};

/**
 * Keeps <html data-theme> right while the app moves between pages without
 * loading them (the first page has it from the server): the board may be dark,
 * the administration one tap away is light. Before paint, so nothing flashes.
 */
export function ThemeKeeper() {
  const pathname = usePathname();
  useLayoutEffect(() => {
    applyTheme(pathname);
  }, [pathname]);
  useEffect(
    () =>
      onDeviceThemeChange(() => {
        applyTheme(pathname);
      }),
    [pathname],
  );
  return null;
}

/**
 * "Automatski", "Svijetlo", "Tamno" (A-222), beside the language menu. Shown only
 * on pages with a night mode. Kept on this device; nothing is sent.
 */
export function ThemeMenu() {
  const t = useTranslations('theme');
  const surface = themeSurfaceOf(usePathname());
  const current = useSyncExternalStore<Theme>(onThemeChange, shownTheme, () => 'auto');
  if (surface === null) return null;
  return (
    <HeaderMenu
      className="theme-menu"
      title={t('title')}
      buttonLabel={t('button', { current: t(current) })}
      mark={<Icon name={ICONS[current]} />}
      options={THEMES.map((theme) => ({
        key: theme,
        label: t(theme),
        mark: <Icon name={ICONS[theme]} />,
        current: theme === current,
      }))}
      onChoose={(theme) => {
        rememberTheme(surface, theme);
      }}
    />
  );
}
