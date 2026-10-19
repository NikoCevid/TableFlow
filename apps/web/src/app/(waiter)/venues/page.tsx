'use client';

import { Alert, Badge } from '@tableflow/ui';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Suspense } from 'react';
import { StaffShell } from '../../../components/staff-shell.tsx';
import { ADMIN_ROUTES } from '../../../components/admin/admin-context.tsx';
import { canAdminister } from '../../../lib/admin/permissions.ts';
import { ROUTES } from '../../../lib/navigation.ts';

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
      {(me) => (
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
                    <Badge>{t(`venues.role.${membership.role}`)}</Badge>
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
                      <Link
                        className="tf-button tf-button--primary"
                        href={ROUTES.orders(membership.venueId)}
                      >
                        {t('venues.open')}
                      </Link>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <p className="row-actions">
            <Link href={ROUTES.account}>{t('nav.account')}</Link>
            {me.user.isPlatformAdmin ? (
              <Link href={ROUTES.platform}>{t('nav.platform')}</Link>
            ) : null}
          </p>
        </div>
      )}
    </StaffShell>
  );
}
