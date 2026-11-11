'use client';

import { AppShell, Wordmark } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { ROUTES } from '../../lib/navigation.ts';

/**
 * The frame of the platform's pages (A-191 e): the same AppShell as the board
 * and the administration. The word mark leads to the console; the page's title
 * is the `h1`; the links on the right are the page's own (as before). Without
 * `nav` there is no side bar (the console, the wizard).
 */
export function PlatformFrame({
  title,
  actions,
  nav,
  navLabel,
  children,
}: {
  readonly title: string;
  readonly actions: ReactNode;
  readonly nav?: ReactNode;
  readonly navLabel?: string;
  readonly children: ReactNode;
}) {
  const t = useTranslations('platform');
  return (
    <AppShell
      rail
      className="platform-shell"
      brand={
        <Link href={ROUTES.platform} aria-label={t('console')}>
          <Wordmark name="TableFlow" />
        </Link>
      }
      context={<h1>{title}</h1>}
      actions={actions}
      {...(nav === undefined ? {} : { nav, navLabel })}
    >
      {children}
    </AppShell>
  );
}
