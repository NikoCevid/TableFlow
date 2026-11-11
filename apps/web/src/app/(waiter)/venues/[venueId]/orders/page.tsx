'use client';

import { useParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { OrdersBoardView } from '../../../../../components/board/orders-board.tsx';
import { StaffShell } from '../../../../../components/staff-shell.tsx';

export default function OrdersPage() {
  const t = useTranslations();
  const { venueId } = useParams<{ venueId: string }>();
  return (
    <StaffShell
      chrome={false}
      title={t('board.title')}
      titleFor={(me) => {
        const venue = me.memberships.find((m) => m.venueId === venueId)?.venueName;
        return venue === undefined ? t('board.title') : t('board.pageTitle', { venue });
      }}
    >
      {(me) => {
        const membership = me.memberships.find((m) => m.venueId === venueId);
        // The server decides; this only avoids opening a socket for a venue
        // the user is not a member of (the API would answer 404 anyway).
        return membership === undefined ? (
          <p role="alert">{t('errors.NOT_FOUND')}</p>
        ) : (
          <OrdersBoardView
            key={venueId}
            venueId={venueId}
            me={me}
            title={t('board.pageTitle', { venue: membership.venueName })}
          />
        );
      }}
    </StaffShell>
  );
}
