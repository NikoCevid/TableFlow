'use client';

import { Alert, AppShell, Button, Icon, type IconName, Wordmark } from '@tableflow/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { ROUTES, homeFor, showsBoardLink } from '../../lib/navigation.ts';
import { can, canAdminister } from '../../lib/admin/permissions.ts';
import { useStaffSession } from '../../lib/use-staff-session.ts';
import { StaffAccount } from '../staff-shell.tsx';
import { useErrorText } from '../error-text.tsx';
import { ADMIN_ROUTES, AdminContext } from './admin-context.tsx';
import { showsMfaReminder } from '../../lib/admin/mfa-reminder.ts';

/**
 * The frame of every admin page (A-191 d): the AppShell as on the board, with
 * the venue on top, the board, "Moj račun" and the person on the right, and the
 * sections with their icons on the side. The member's context for the pages.
 */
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
  const pathname = usePathname();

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
          <Link href={homeFor(me)}>{t('nav.venues')}</Link>
        </p>
      </main>
    );
  }

  const items: { href: string; label: string; icon: IconName; show: boolean }[] = [
    {
      href: ADMIN_ROUTES.overview(venueId),
      label: t('admin.nav.overview'),
      icon: 'plan',
      show: true,
    },
    {
      href: ADMIN_ROUTES.live(venueId),
      label: t('admin.nav.live'),
      icon: 'plan',
      // A-213: the owner sees the floor plan live, read only (the platform never sees orders).
      show: can(membership, 'order.read'),
    },
    {
      href: ADMIN_ROUTES.menu(venueId),
      label: t('admin.nav.menu'),
      icon: 'offer',
      // A-213: the owner sees the menu and changes prices and "sold out" there.
      show: can(membership, 'menu.write') || can(membership, 'menu.price'),
    },
    {
      href: ADMIN_ROUTES.tables(venueId),
      label: t('admin.nav.tables'),
      icon: 'qr',
      // A-213: the owner sees the tables and their QR codes (and prints them).
      show: can(membership, 'table.write') || can(membership, 'qr.read'),
    },
    {
      href: ADMIN_ROUTES.staff(venueId),
      label: t('admin.nav.staff'),
      icon: 'users',
      show: can(membership, 'member.read'),
    },
    {
      href: ADMIN_ROUTES.settings(venueId),
      label: t('admin.nav.settings'),
      icon: 'settings',
      // A-213: the owner sees the settings; only the platform changes them.
      show: can(membership, 'venue.update') || can(membership, 'audit.read'),
    },
    {
      href: ADMIN_ROUTES.orders(venueId),
      label: t('admin.nav.orders'),
      icon: 'list',
      show: can(membership, 'order.read'),
    },
    {
      href: ADMIN_ROUTES.analytics(venueId),
      label: t('admin.nav.analytics'),
      icon: 'chart',
      show: can(membership, 'analytics.read'),
    },
    {
      href: ADMIN_ROUTES.audit(venueId),
      label: t('admin.nav.audit'),
      icon: 'audit',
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
          roles: membership.roles,
        },
        venueId,
        routes: ADMIN_ROUTES,
      }}
    >
      <AppShell
        className="admin-shell"
        brand={
          <Link href={homeFor(me)} aria-label={t('board.home')}>
            <Wordmark name="TableFlow" />
          </Link>
        }
        context={
          <h1>
            {membership.venueName} · {t('admin.title')}
          </h1>
        }
        actions={
          <>
            {showsBoardLink(membership.roles) ? (
              <Link className="tf-button tf-button--ghost" href={ROUTES.orders(venueId)}>
                <Icon name="plan" />
                {t('admin.nav.board')}
              </Link>
            ) : null}
            <Link className="tf-button tf-button--ghost" href={ROUTES.account}>
              {t('nav.account')}
            </Link>
            <StaffAccount me={me} />
          </>
        }
        navLabel={t('admin.nav.label')}
        nav={
          <ul>
            {items
              .filter((item) => item.show)
              .map((item) => (
                <li key={item.href}>
                  <Link href={item.href} aria-current={pathname === item.href ? 'page' : undefined}>
                    <Icon name={item.icon} />
                    <span>{item.label}</span>
                  </Link>
                </li>
              ))}
          </ul>
        }
      >
        {showsMfaReminder(membership.roles, me.mfa) ? (
          // The test id on a wrapper: Alert passes on only its own props.
          <div data-testid="mfa-reminder" className="mfa-reminder-wrap">
            <Alert tone="info" live="none" className="mfa-reminder">
              <Icon name="info" /> {t('admin.mfaReminder.text')}{' '}
              <Link href={ROUTES.account}>{t('admin.mfaReminder.link')}</Link>
            </Alert>
          </div>
        ) : null}
        {children}
      </AppShell>
    </AdminContext.Provider>
  );
}
