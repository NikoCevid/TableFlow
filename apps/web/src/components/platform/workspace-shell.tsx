'use client';

import { PLATFORM_SETUP_PERMISSIONS } from '@tableflow/shared';
import { Alert, Button, Icon, type IconName } from '@tableflow/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { useResource } from '../../lib/admin/use-resource.ts';
import { type Me, api, call } from '../../lib/api.ts';
import { ROUTES } from '../../lib/navigation.ts';
import { useStaffSession } from '../../lib/use-staff-session.ts';
import { AdminContext, WORKSPACE_ROUTES } from '../admin/admin-context.tsx';
import { useErrorText } from '../error-text.tsx';
import { PlatformFrame } from './platform-frame.tsx';

/**
 * The platform's workspace of one venue (A-188): the venue's own administration
 * pages, used by a platform administrator who is never a member. Its tabs are
 * what setting a venue up needs; orders, analytics and the audit log are not
 * among them (and their URLs here are the app's 404). Framed as the board and
 * the administration (A-191 e): the tabs on the side, the banner above the page.
 */
export function WorkspaceShell({
  venueId,
  children,
}: {
  readonly venueId: string;
  readonly children: ReactNode;
}) {
  const t = useTranslations();
  const errorText = useErrorText();
  const session = useStaffSession();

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
  if (!session.me.user.isPlatformAdmin) {
    return (
      <main id="content" className="shell-main tf-stack">
        <Alert tone="warning">{t('platform.noAccess')}</Alert>
        <p>
          <Link href={ROUTES.venues}>{t('nav.venues')}</Link>
        </p>
      </main>
    );
  }
  return (
    <Workspace venueId={venueId} me={session.me}>
      {children}
    </Workspace>
  );
}

function Workspace({
  venueId,
  me,
  children,
}: {
  readonly venueId: string;
  readonly me: Me;
  readonly children: ReactNode;
}) {
  const t = useTranslations();
  const tw = useTranslations('platform.workspace');
  const errorText = useErrorText();
  const pathname = usePathname();
  const venue = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}', { params: { path: { venueId } } })),
    [venueId],
  );

  const actions = (
    <>
      <Link className="tf-button tf-button--ghost" href={ROUTES.platform}>
        {tw('back')}
      </Link>
      <Link className="tf-button tf-button--ghost" href={ROUTES.account}>
        {t('nav.account')}
      </Link>
    </>
  );

  if (venue.state.status !== 'ready') {
    return (
      <PlatformFrame title={t('platform.console')} actions={actions}>
        <div className="tf-stack">
          {venue.state.status === 'error' ? (
            <Alert tone="danger" live="alert">
              {errorText(venue.state.error)}
            </Alert>
          ) : (
            <p role="status">{t('common.loading')}</p>
          )}
        </div>
      </PlatformFrame>
    );
  }
  const venueName = venue.state.value.name;
  const tabs: { href: string; label: string; icon: IconName }[] = [
    { href: WORKSPACE_ROUTES.overview(venueId), label: tw('tabs.overview'), icon: 'venue' },
    { href: WORKSPACE_ROUTES.menu(venueId), label: tw('tabs.menu'), icon: 'offer' },
    { href: WORKSPACE_ROUTES.tables(venueId), label: tw('tabs.tables'), icon: 'qr' },
    { href: WORKSPACE_ROUTES.floorPlans(venueId), label: tw('tabs.floorPlans'), icon: 'plan' },
    { href: WORKSPACE_ROUTES.staff(venueId), label: tw('tabs.staff'), icon: 'users' },
    { href: WORKSPACE_ROUTES.settings(venueId), label: tw('tabs.settings'), icon: 'settings' },
  ];

  return (
    <AdminContext.Provider
      value={{
        me,
        access: { venueName, permissions: PLATFORM_SETUP_PERMISSIONS, roles: null },
        venueId,
        routes: WORKSPACE_ROUTES,
      }}
    >
      <PlatformFrame
        title={t('platform.console')}
        actions={actions}
        navLabel={tw('label')}
        nav={
          <ul>
            {tabs.map((tab) => (
              <li key={tab.href}>
                <Link
                  href={tab.href}
                  aria-current={
                    pathname === tab.href ||
                    (tab.href !== WORKSPACE_ROUTES.overview(venueId) &&
                      pathname.startsWith(`${tab.href}/`))
                      ? 'page'
                      : undefined
                  }
                >
                  <Icon name={tab.icon} />
                  <span>{tab.label}</span>
                </Link>
              </li>
            ))}
          </ul>
        }
      >
        <div className="ws-banner" data-testid="workspace-banner">
          <span>
            {tw.rich('banner', {
              venue: venueName,
              strong: (chunks) => <strong>{chunks}</strong>,
            })}
          </span>
          <Link className="tf-button tf-button--secondary" href={ROUTES.platform}>
            ← {tw('back')}
          </Link>
        </div>
        {children}
      </PlatformFrame>
    </AdminContext.Provider>
  );
}
