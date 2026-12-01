'use client';

import { useParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { KitchenScreenView } from '../../../../../components/kitchen/kitchen-screen.tsx';
import { StaffShell } from '../../../../../components/staff-shell.tsx';

/** The kitchen screen (A-205 phase 2d). The server decides who may read and move what. */
export default function KitchenPage() {
  const t = useTranslations();
  const { venueId } = useParams<{ venueId: string }>();
  return (
    <StaffShell
      chrome={false}
      title={t('kitchen.title')}
      titleFor={(me) => {
        const venue = me.memberships.find((m) => m.venueId === venueId)?.venueName;
        return venue === undefined ? t('kitchen.title') : t('kitchen.pageTitle', { venue });
      }}
    >
      {(me) => {
        const membership = me.memberships.find((m) => m.venueId === venueId);
        return membership === undefined ? (
          <p role="alert">{t('errors.NOT_FOUND')}</p>
        ) : (
          <KitchenScreenView
            key={venueId}
            venueId={venueId}
            me={me}
            title={t('kitchen.pageTitle', { venue: membership.venueName })}
          />
        );
      }}
    </StaffShell>
  );
}
