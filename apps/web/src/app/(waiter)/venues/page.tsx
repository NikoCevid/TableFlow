'use client';

import { Alert, Badge } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { StaffShell } from '../../../components/staff-shell.tsx';
import { ROUTES } from '../../../lib/navigation.ts';

export default function VenuesPage() {
  const t = useTranslations();
  return (
    <StaffShell title={t('venues.title')} showVenuesLink={false}>
      {(me) =>
        me.memberships.length === 0 ? (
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
                  <Link
                    className="tf-button tf-button--primary"
                    href={ROUTES.orders(membership.venueId)}
                  >
                    {t('venues.open')}
                  </Link>
                ) : null}
              </li>
            ))}
          </ul>
        )
      }
    </StaffShell>
  );
}
