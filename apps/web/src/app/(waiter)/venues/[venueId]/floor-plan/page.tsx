'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { FloorPlanView } from '../../../../../components/floor-plan/floor-plan-view.tsx';
import { StaffShell } from '../../../../../components/staff-shell.tsx';
import { ROUTES } from '../../../../../lib/navigation.ts';

/** The published floor plan, read-only, for everyone on shift (the board's own view is phase c). */
export default function FloorPlanPage() {
  const t = useTranslations();
  const { venueId } = useParams<{ venueId: string }>();
  return (
    <StaffShell
      title={t('floorPlan.title')}
      status={
        <Link className="tf-button tf-button--ghost" href={ROUTES.orders(venueId)}>
          {t('board.title')}
        </Link>
      }
    >
      {(me) =>
        me.memberships.some((m) => m.venueId === venueId) ? (
          <FloorPlanView key={venueId} venueId={venueId} />
        ) : (
          <p role="alert">{t('errors.NOT_FOUND')}</p>
        )
      }
    </StaffShell>
  );
}
