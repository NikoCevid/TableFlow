'use client';

import { AppShell, Wordmark } from '@tableflow/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { ROUTES } from '../../lib/navigation.ts';
import { LanguageMenu } from '../language-menu.tsx';
import { SignOutButton } from '../staff-shell.tsx';

/**
 * The frame of every platform page (A-191 e, A-214 7): the same AppShell as
 * the board and the administration, and one top bar on every page: the word
 * mark (to the console), the page's title (its `h1`), the platform's two
 * places ("Kafići", "Katalog"), "Moj račun" and "Odjava". `actions` adds a
 * page's own before them. Without `nav` there is no side bar (the console,
 * the wizard, the catalogue, the account).
 */
export function PlatformFrame({
  title,
  actions,
  nav,
  navLabel,
  children,
}: {
  readonly title: string;
  readonly actions?: ReactNode;
  readonly nav?: ReactNode;
  readonly navLabel?: string;
  readonly children: ReactNode;
}) {
  const t = useTranslations();
  const pathname = usePathname();
  const catalog = pathname.startsWith(ROUTES.platformCatalog);
  const account = pathname.startsWith(ROUTES.account);
  // "Kafići": the console, the wizard and every venue's workspace.
  const venues = pathname.startsWith(ROUTES.platform) && !catalog;
  const current = (here: boolean) => (here ? ({ 'aria-current': 'page' } as const) : {});
  return (
    <AppShell
      rail
      className="platform-shell"
      brand={
        <Link href={ROUTES.platform} aria-label={t('platform.console')}>
          <Wordmark name="TableFlow" />
        </Link>
      }
      context={<h1>{title}</h1>}
      actions={
        <>
          {actions}
          <nav className="platform-top-nav" aria-label={t('platform.topNav')}>
            <Link
              className="tf-button tf-button--ghost"
              href={ROUTES.platform}
              {...current(venues)}
            >
              {t('platform.venues')}
            </Link>
            <Link
              className="tf-button tf-button--ghost"
              href={ROUTES.platformCatalog}
              {...current(catalog)}
            >
              {t('platform.catalogNav')}
            </Link>
            <Link
              className="tf-button tf-button--ghost"
              href={ROUTES.account}
              {...current(account)}
            >
              {t('nav.account')}
            </Link>
          </nav>
          <LanguageMenu owner="account" />
          <SignOutButton />
        </>
      }
      {...(nav === undefined ? {} : { nav, navLabel })}
    >
      {children}
    </AppShell>
  );
}
