'use client';

import { Alert, Badge } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { StaffShell } from '../../../components/staff-shell.tsx';
import { ADMIN_ROUTES } from '../../../components/admin/admin-context.tsx';
import { canAdminister } from '../../../lib/admin/permissions.ts';
import { ROUTES } from '../../../lib/navigation.ts';

export default function VenuesPage() {
  const t = useTranslations();
  return (
    <StaffShell title={t('venues.title')} showVenuesLink={false}>
      {(me) => (
        <div className="tf-stack">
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
