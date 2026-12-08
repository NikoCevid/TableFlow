'use client';

import { Alert, Badge } from '@tableflow/ui';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Suspense, useEffect } from 'react';
import { StaffShell } from '../../../components/staff-shell.tsx';
import { ADMIN_ROUTES } from '../../../components/admin/admin-context.tsx';
import { canAdminister } from '../../../lib/admin/permissions.ts';
import { ROUTES, showsBoardLink, singleVenueHome } from '../../../lib/navigation.ts';

export default function VenuesPage() {
  return (
    <Suspense>
      <Venues />
    </Suspense>
  );
}

function Venues() {
  const t = useTranslations();
  // The board sends here when access to its venue ended (or never existed).
  const accessEnded = useSearchParams().get('access') === 'ended';
  return (
    <StaffShell title={t('venues.title')} showVenuesLink={false}>
      {(me) =>
        me.user.isPlatformAdmin ? (
          <GoTo path={ROUTES.platform} />
        ) : !accessEnded && singleVenueHome(me.memberships) !== null ? (
          // A-214, 2: a member of one venue has nothing to choose here.
          <GoTo path={singleVenueHome(me.memberships) ?? ROUTES.venues} />
        ) : (
          <div className="tf-stack">
            {accessEnded ? (
              <Alert tone="warning" live="alert">
                {t('venues.accessEnded')}
              </Alert>
            ) : null}
            {me.memberships.length === 0 ? (
              <Alert>{t('venues.none')}</Alert>
            ) : (
              <ul className="venue-list">
                {me.memberships.map((membership) => (
                  <li key={membership.venueId} className="tf-card">
                    <div>
                      <strong>{membership.venueName}</strong>{' '}
                      {membership.roles.map((role) => (
                        <Badge key={role}>{t(`venues.role.${role}`)}</Badge>
                      ))}
                      {membership.venueStatus === 'ACTIVE' ? null : (
                        <>
                          {' '}
                          <Badge tone="warning">{t('venues.inactive')}</Badge>
                        </>
                      )}
                    </div>
                    {membership.venueStatus === 'ACTIVE' ? (
                      <div className="row-actions">
                        {canAdminister(membership) ? (
                          <Link
                            className="tf-button tf-button--secondary"
                            href={ADMIN_ROUTES.overview(membership.venueId)}
                          >
                            {t('venues.admin')}
                          </Link>
                        ) : null}
                        {/* A-214, 2: the board is a waiter's; an owner without WAITER does not see it. */}
                        {showsBoardLink(membership.roles) ? (
                          <Link
                            className="tf-button tf-button--primary"
                            href={ROUTES.orders(membership.venueId)}
                          >
                            {t('venues.open')}
                          </Link>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            <p className="row-actions">
              <Link href={ROUTES.account}>{t('nav.account')}</Link>
            </p>
          </div>
        )
      }
    </StaffShell>
  );
}

/**
 * Somewhere else is this user's list: a platform administrator is never a
 * member of a venue (A-195), their list is the platform's (A-212); a member
 * of one venue goes straight to it (A-214, 2). Old bookmarks land there.
 */
function GoTo({ path }: { readonly path: string }) {
  const t = useTranslations();
  const router = useRouter();
  useEffect(() => {
    router.replace(path);
  }, [router, path]);
  return <p role="status">{t('app.loading')}</p>;
}
