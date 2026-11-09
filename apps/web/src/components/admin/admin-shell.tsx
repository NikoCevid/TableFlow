'use client';

import { Alert, Button } from '@tableflow/ui';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type ReactNode, useState } from 'react';
import { ROUTES } from '../../lib/navigation.ts';
import { can, canAdminister } from '../../lib/admin/permissions.ts';
import { signOut, useStaffSession } from '../../lib/use-staff-session.ts';
import { useErrorText } from '../error-text.tsx';
import { ADMIN_ROUTES, AdminContext } from './admin-context.tsx';

/** Header, side navigation and the member's context for every admin page (desktop first). */
export function AdminShell({
  venueId,
  children,
}: {
  readonly venueId: string;
  readonly children: ReactNode;
}) {
  const t = useTranslations();
  const errorText = useErrorText();
  const session = useStaffSession();
  const router = useRouter();
  const pathname = usePathname();
  const [logoutError, setLogoutError] = useState<unknown>(null);

  if (session.status === 'loading') {
    return (
      <main id="content" className="shell-main">
        <p role="status">{t('common.loading')}</p>
      </main>
    );
  }
  if (session.status === 'error') {
    return (
      <main id="content" className="shell-main tf-stack">
        <Alert tone="danger" live="alert">
          {errorText(session.error)}
        </Alert>
        <div>
          <Button onClick={session.retry}>{t('common.retry')}</Button>
        </div>
      </main>
    );
  }
  const me = session.me;
  const membership = me.memberships.find((m) => m.venueId === venueId);
  if (membership === undefined || !canAdminister(membership)) {
    return (
      <main id="content" className="shell-main tf-stack">
        <Alert tone="warning">{t('admin.noAccess')}</Alert>
        <p>
          <Link href={ROUTES.venues}>{t('nav.venues')}</Link>
        </p>
      </main>
    );
  }

  const items: { href: string; label: string; show: boolean }[] = [
    { href: ADMIN_ROUTES.overview(venueId), label: t('admin.nav.overview'), show: true },
    {
      href: ADMIN_ROUTES.menu(venueId),
      label: t('admin.nav.menu'),
      show: can(membership, 'menu.write'),
    },
    {
      href: ADMIN_ROUTES.tables(venueId),
      label: t('admin.nav.tables'),
      show: can(membership, 'table.write'),
    },
    {
      href: ADMIN_ROUTES.staff(venueId),
      label: t('admin.nav.staff'),
      show: can(membership, 'member.read'),
    },
    {
      href: ADMIN_ROUTES.settings(venueId),
      label: t('admin.nav.settings'),
      show: can(membership, 'venue.update'),
    },
    {
      href: ADMIN_ROUTES.orders(venueId),
      label: t('admin.nav.orders'),
      show: can(membership, 'order.read'),
    },
    {
      href: ADMIN_ROUTES.analytics(venueId),
      label: t('admin.nav.analytics'),
      show: can(membership, 'analytics.read'),
    },
    {
      href: ADMIN_ROUTES.audit(venueId),
      label: t('admin.nav.audit'),
      show: can(membership, 'audit.read'),
    },
  ];

  return (
    <AdminContext.Provider
      value={{
        me,
        access: {
          venueName: membership.venueName,
          permissions: membership.permissions,
          role: membership.role,
        },
        venueId,
        routes: ADMIN_ROUTES,
      }}
    >
      <div className="admin">
        <header className="shell-header">
          <h1>
            {membership.venueName} · {t('admin.title')}
          </h1>
          <Link className="tf-button tf-button--ghost" href={ROUTES.orders(venueId)}>
            {t('admin.nav.board')}
          </Link>
          <Link className="tf-button tf-button--ghost" href={ROUTES.venues}>
            {t('nav.venues')}
          </Link>
          <Link className="tf-button tf-button--ghost" href={ROUTES.account}>
            {t('nav.account')}
          </Link>
          <Button
            variant="secondary"
            onClick={() => {
              setLogoutError(null);
              signOut((path) => {
                router.replace(path);
              }).catch(setLogoutError);
            }}
          >
            {t('nav.logout')}
          </Button>
        </header>
        <div className="admin__body">
          <nav className="admin__nav" aria-label={t('admin.nav.label')}>
            <ul>
              {items
                .filter((item) => item.show)
                .map((item) => (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      aria-current={pathname === item.href ? 'page' : undefined}
                    >
                      {item.label}
                    </Link>
                  </li>
                ))}
            </ul>
          </nav>
          <main id="content" className="admin__main">
            {logoutError === null ? null : (
              <Alert tone="danger" live="alert" className="board-notice">
                {t('nav.logoutFailed')} {errorText(logoutError)}
              </Alert>
            )}
            {children}
          </main>
        </div>
      </div>
    </AdminContext.Provider>
  );
}
