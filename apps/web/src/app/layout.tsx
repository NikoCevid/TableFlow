import '@tableflow/ui/tokens.css';
import './globals.css';
import { THEME } from '@tableflow/ui/theme';
import type { Metadata, Viewport } from 'next';
import { NextIntlClientProvider } from 'next-intl';
import { getLocale, getTranslations } from 'next-intl/server';
import { headers } from 'next/headers';
import { connection } from 'next/server';
import type { ReactNode } from 'react';
import { ErrorReporting } from '../components/error-reporting.tsx';
import { FocusModality } from '../components/focus-modality.tsx';
import { ThemeKeeper } from '../components/theme-menu.tsx';
import { THEME_HEADER, type Theme, isTheme } from '../lib/theme.ts';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('app');
  return {
    title: t('name'),
    applicationName: t('name'),
    // Staff pages and guest pages are private: never indexed.
    robots: { index: false, follow: false },
    referrer: 'no-referrer',
  };
}

/** The theme src/proxy.ts chose for this page (A-222). */
async function pageTheme(): Promise<Theme> {
  const theme = (await headers()).get(THEME_HEADER);
  return isTheme(theme) ? theme : 'light';
}

const VIEWPORT: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // A-214, 1: the page reaches the screen's edges, so env(safe-area-inset-*)
  // has values on an iPhone; what sits at the bottom keeps clear of the home
  // indicator by --tf-bottom-gap.
  viewportFit: 'cover',
};

export async function generateViewport(): Promise<Viewport> {
  const theme = await pageTheme();
  return {
    ...VIEWPORT,
    themeColor:
      theme === 'auto'
        ? [
            { media: '(prefers-color-scheme: light)', color: THEME.browserBar },
            { media: '(prefers-color-scheme: dark)', color: THEME.browserBarDark },
          ]
        : theme === 'dark'
          ? THEME.browserBarDark
          : THEME.browserBar,
  };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Rendered per request: the scripts carry this response's CSP nonce (src/proxy.ts).
  await connection();
  const locale = await getLocale();
  const t = await getTranslations('app');
  return (
    // The browser may have moved the theme on since (ThemeKeeper).
    <html lang={locale} data-theme={await pageTheme()} suppressHydrationWarning>
      <body>
        <FocusModality />
        <ThemeKeeper />
        <ErrorReporting />
        <a className="skip-link" href="#content">
          {t('skipToContent')}
        </a>
        <NextIntlClientProvider>{children}</NextIntlClientProvider>
      </body>
    </html>
  );
}
