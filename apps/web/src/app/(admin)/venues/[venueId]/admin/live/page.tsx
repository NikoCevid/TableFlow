'use client';

import { Alert, Badge } from '@tableflow/ui';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { useAdmin } from '../../../../../../components/admin/admin-context.tsx';
import { BoardPlan } from '../../../../../../components/board/board-plan.tsx';
import { useErrorText } from '../../../../../../components/error-text.tsx';
import { type Venue, api, call } from '../../../../../../lib/api.ts';
import { tableStates } from '../../../../../../lib/board-tables.ts';
import { boardStatus } from '../../../../../../lib/board.ts';
import { ROUTES } from '../../../../../../lib/navigation.ts';
import { signInAgain } from '../../../../../../lib/use-staff-session.ts';
import { useNow } from '../../../../../../lib/use-now.ts';
import { type VenueChange, useOrdersBoard } from '../../../../../../lib/use-orders-board.ts';
import { usePublishedPlans } from '../../../../../../lib/use-published-plans.ts';
import type { RealtimeEndCode } from '../../../../../../lib/use-realtime-socket.ts';
import { snapshotName } from '../../../../../../lib/guest/text.ts';
import { useMenuLocale } from '../../../../../../lib/guest/use-locale.ts';

/**
 * "Tlocrt uživo" (A-213, 12): the owner sees the venue's floor plan as the
 * waiters do, with the same table states (free, new, waiting N min,
 * accepted), live. Read only: nothing is accepted or moved from here.
 */
export default function LivePlanPage() {
  const locale = useMenuLocale();
  const t = useTranslations('board');
  const tl = useTranslations('admin.live');
  const errorText = useErrorText();
  const router = useRouter();
  const { venueId } = useAdmin();
  const now = useNow(1000);
  const plans = usePublishedPlans(venueId);
  const refreshPlans = plans.refresh;
  const [venue, setVenue] = useState<Venue | null>(null);
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    call(api().GET('/api/v1/venues/{venueId}', { params: { path: { venueId } } })).then(
      (result) => {
        if (!cancelled) setVenue(result);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [venueId]);

  const onEnded = useCallback(
    (code: RealtimeEndCode) => {
      if (code === 'UNAUTHENTICATED' || code === 'SESSION_EXPIRED') {
        router.replace(signInAgain(`/venues/${venueId}/admin/live`));
      } else if (code === 'FORBIDDEN' || code === 'NOT_FOUND') {
        router.replace(ROUTES.venuesAccessEnded);
      }
    },
    [router, venueId],
  );
  const onVenueChange = useCallback(
    (change: VenueChange) => {
      if (change !== 'product') refreshPlans();
    },
    [refreshPlans],
  );
  const board = useOrdersBoard(venueId, onEnded, onVenueChange);
  const states = useMemo(() => tableStates(board.orders.values()), [board.orders]);
  const spaces = plans.value?.plans ?? [];
  const space = spaces.find((candidate) => candidate.id === spaceId) ?? spaces[0];
  const alertSeconds = venue?.unacknowledgedAlertSeconds ?? 60;

  const panel = (tableId: string): ReactNode => {
    const orders = states.get(tableId)?.orders ?? [];
    return orders.length === 0 ? (
      <p className="muted">{t('plan.state.free')}</p>
    ) : (
      <ol className="live-orders" data-testid="live-orders">
        {orders.map((order) => (
          <li key={order.id}>
            <strong>{t('order', { number: order.number })}</strong>{' '}
            <Badge tone={order.status === 'PENDING' ? 'warning' : 'accent'}>
              {t(`status.${boardStatus(order.status)}`)}
            </Badge>
            <ul>
              {order.items.map((line) => (
                <li key={line.id}>
                  {line.quantity}× {snapshotName(line.productName, line.productNameI18n, locale)}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
    );
  };

  return (
    // A-223, 4: the plan fills the screen of a tablet held sideways, its panel beside it.
    <section data-testid="live-plan" className="live-page page-fill">
      <div className="admin-section__head live-page__head">
        <h2 className="admin-title">{tl('title')}</h2>
        <p className="muted">{tl('hint')}</p>
      </div>
      {board.loadError === null && plans.error === null ? null : (
        <Alert tone="danger" live="alert">
          {errorText(board.loadError ?? plans.error)}
        </Alert>
      )}
      {venue?.orderingEnabled === false ? (
        <Alert tone="warning" live="status" className="board-notice">
          {t('orderingPaused')}
        </Alert>
      ) : null}
      {!board.loaded || plans.value === null ? (
        plans.error === null ? (
          <p role="status">{t('connection.connecting')}</p>
        ) : null
      ) : space === undefined ? (
        <p>{tl('noPlan')}</p>
      ) : (
        <section id="live-space-panel" aria-label={space.name}>
          <BoardPlan
            published={plans.value}
            space={space}
            states={states}
            now={now}
            alertSeconds={alertSeconds}
            selectedTableId={selected}
            onSelectTable={setSelected}
            renderTable={panel}
            tools={
              spaces.length < 2 ? null : (
                <div role="group" aria-label={t('plan.spaces')} className="board-spaces">
                  {spaces.map((candidate) => (
                    <button
                      key={candidate.id}
                      type="button"
                      aria-pressed={candidate.id === space.id}
                      className="tf-chip board-space"
                      onClick={() => {
                        setSpaceId(candidate.id);
                        setSelected(null);
                      }}
                    >
                      {candidate.name}
                    </button>
                  ))}
                </div>
              )
            }
          />
        </section>
      )}
    </section>
  );
}
