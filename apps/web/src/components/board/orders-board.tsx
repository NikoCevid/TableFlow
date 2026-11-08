'use client';

import { Alert, Button, IconButton, Toast } from '@tableflow/ui';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_TIME_ZONE } from '../../i18n/locales.ts';
import { AlarmSound } from '../../lib/alarm-sound.ts';
import { type StaffOrder, type TransitionTarget, type Venue, api, call } from '../../lib/api.ts';
import { newBySpace, tableStates, waitingForAcceptance } from '../../lib/board-tables.ts';
import { ACTIVE_COLUMNS, alarmingOrders, boardStatus, columns } from '../../lib/board.ts';
import { displayTime } from '../../lib/format.ts';
import { ROUTES, withNext } from '../../lib/navigation.ts';
import { useNow } from '../../lib/use-now.ts';
import { useDarkTheme } from '../../lib/use-dark-theme.ts';
import { type VenueChange, useOrdersBoard } from '../../lib/use-orders-board.ts';
import { useProductAvailability } from '../../lib/use-product-availability.ts';
import { usePublishedPlans } from '../../lib/use-published-plans.ts';
import type { RealtimeEndCode } from '../../lib/use-realtime-socket.ts';
import { useWakeLock } from '../../lib/use-wake-lock.ts';
import { useErrorText } from '../error-text.tsx';
import { BoardPlan } from './board-plan.tsx';
import { CancelDialog } from './cancel-dialog.tsx';
import { OfferPanel } from './offer-panel.tsx';
import { OrderCard } from './order-card.tsx';

/** How long a success message shows (ms). */
const TOAST_MS = 3000;
/** How often the alarm sounds while something waits (ms). */
const ALARM_REPEAT_MS = 4000;

type Target = TransitionTarget;
type View = 'plan' | 'list';

export function OrdersBoardView({ venueId }: { readonly venueId: string }) {
  const t = useTranslations('board');
  const errorText = useErrorText();
  const router = useRouter();
  const now = useNow(1000);
  const [venue, setVenue] = useState<Venue | null>(null);
  const [venueError, setVenueError] = useState<unknown>(null);
  const [busyOrder, setBusyOrder] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<StaffOrder | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'success' | 'danger'; text: string } | null>(
    null,
  );
  const sound = useRef<AlarmSound | null>(null);
  const [soundOn, setSoundOn] = useState(false);
  const wakeLock = useWakeLock(true);
  // A success says so for a moment; an error waits for the user.
  useEffect(() => {
    if (feedback?.tone !== 'success') return;
    const timer = setTimeout(() => {
      setFeedback((current) => (current === feedback ? null : current));
    }, TOAST_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [feedback]);
  useDarkTheme();
  const plans = usePublishedPlans(venueId);
  const refreshPlans = plans.refresh;
  const [chosenView, setChosenView] = useState<View | null>(null);
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [selectedTable, setSelectedTable] = useState<string | null>(null);

  const onEnded = useCallback(
    (code: RealtimeEndCode) => {
      const here = ROUTES.orders(venueId);
      if (code === 'UNAUTHENTICATED' || code === 'SESSION_EXPIRED') {
        router.replace(withNext(ROUTES.login, here));
      } else if (code === 'MFA_REQUIRED') {
        // The verify page sends on to enrolment when that is what is missing.
        router.replace(withNext(ROUTES.mfaVerify, here));
      } else if (code === 'FORBIDDEN' || code === 'NOT_FOUND') {
        // Not (or no longer) a member, or no such venue: say so on the list.
        router.replace(ROUTES.venuesAccessEnded);
      }
    },
    [router, venueId],
  );

  const [offerOpen, setOfferOpen] = useState(false);
  const [offerChanged, setOfferChanged] = useState(0);
  const onVenueChange = useCallback(
    (change: VenueChange) => {
      if (change !== 'floor_plan') setOfferChanged((n) => n + 1);
      // A new layout shows at once, without a reload of the page.
      if (change !== 'product') refreshPlans();
    },
    [refreshPlans],
  );
  const board = useOrdersBoard(venueId, onEnded, onVenueChange);
  const availability = useProductAvailability(venueId);

  const markSoldOut = (productId: string, name: string) => {
    availability.change(productId, name, false).catch((error: unknown) => {
      setFeedback({ tone: 'danger', text: errorText(error) });
    });
  };
  const undoAvailability = () => {
    availability.undo().catch((error: unknown) => {
      setFeedback({ tone: 'danger', text: errorText(error) });
    });
  };
  const availabilityNotice =
    availability.notice === null ? null : (
      <Alert tone="success" live="status" className="board-notice offer-notice">
        <span>
          {t(availability.notice.available ? 'offer.nowAvailable' : 'offer.nowSoldOut', {
            name: availability.notice.name,
          })}
        </span>{' '}
        <Button variant="secondary" onClick={undoAvailability}>
          {t('offer.undo')}
        </Button>
      </Alert>
    );

  useEffect(() => {
    let cancelled = false;
    call(api().GET('/api/v1/venues/{venueId}', { params: { path: { venueId } } })).then(
      (result) => {
        if (!cancelled) setVenue(result);
      },
      (error: unknown) => {
        if (!cancelled) setVenueError(error);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [venueId]);

  const alertSeconds = venue?.unacknowledgedAlertSeconds ?? 60;
  const timeZone = venue?.timezone ?? DEFAULT_TIME_ZONE;
  const state = useMemo(
    () => ({ orders: board.orders, loaded: board.loaded }),
    [board.orders, board.loaded],
  );
  const lists = useMemo(() => columns(state, now), [state, now]);
  const alarming = alarmingOrders(state, now, alertSeconds);
  const alarmCount = alarming.length;
  const tables = useMemo(() => tableStates(board.orders.values(), now), [board.orders, now]);
  const waiting = waitingForAcceptance(tables);
  const spaces = plans.value?.plans ?? [];
  const newCounts = newBySpace(spaces, tables);
  const space = spaces.find((candidate) => candidate.id === spaceId) ?? spaces[0];
  // A venue with a published plan opens on it; without one (or while it cannot be read), the list.
  const view: View | null =
    chosenView ??
    (plans.value === null
      ? plans.error === null
        ? null
        : 'list'
      : spaces.length > 0
        ? 'plan'
        : 'list');

  useEffect(() => {
    if (!soundOn || alarmCount === 0) return;
    sound.current?.beep();
    const timer = setInterval(() => sound.current?.beep(), ALARM_REPEAT_MS);
    return () => {
      clearInterval(timer);
    };
  }, [soundOn, alarmCount]);

  useEffect(
    () => () => {
      void sound.current?.disable();
    },
    [],
  );

  const toggleSound = async () => {
    if (soundOn) {
      await sound.current?.disable();
      sound.current = null;
      setSoundOn(false);
      return;
    }
    sound.current ??= new AlarmSound((running) => {
      // iOS suspends audio (calls, other apps, the lock screen): say so.
      setSoundOn(running);
    });
    setSoundOn(await sound.current.unlock());
  };

  const act = async (order: StaffOrder, request: () => Promise<{ order: StaffOrder }>) => {
    setBusyOrder(order.id);
    setFeedback(null);
    try {
      const result = await request();
      setFeedback({
        tone: 'success',
        text: t('done', {
          number: result.order.number,
          status: t(`status.${boardStatus(result.order.status)}`),
        }),
      });
      return true;
    } catch (error) {
      setFeedback({ tone: 'danger', text: errorText(error) });
      return false;
    } finally {
      setBusyOrder(null);
    }
  };

  const move = (order: StaffOrder, to: Target) => {
    void act(order, () => board.transition(order, to));
  };
  const acknowledge = (order: StaffOrder) => {
    void act(order, () => board.acknowledge(order));
  };
  const confirmCancel = (order: StaffOrder, reason: string | undefined) => {
    void act(order, () => board.transition(order, 'CANCELLED', reason)).then((ok) => {
      if (ok) setCancelling(null);
    });
  };

  const card = (order: StaffOrder, compact = false) => (
    <li key={order.id}>
      <OrderCard
        compact={compact}
        order={order}
        now={now}
        alertSeconds={alertSeconds}
        timeZone={timeZone}
        busy={busyOrder === order.id}
        onMove={move}
        onCancel={setCancelling}
        onAcknowledge={acknowledge}
        onSoldOut={markSoldOut}
      />
    </li>
  );

  return (
    <div className={`board-page${view === 'plan' ? ' board-page--plan' : ''}`}>
      <div className="board-bar">
        {view === 'plan' && spaces.length > 0 ? (
          <div role="tablist" aria-label={t('plan.spaces')} className="board-spaces">
            {spaces.map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                role="tab"
                id={`board-space-${candidate.id}`}
                aria-selected={candidate.id === space?.id}
                aria-controls="board-space-panel"
                className="board-space"
                onClick={() => {
                  setSpaceId(candidate.id);
                }}
              >
                {t('plan.space', { name: candidate.name, count: newCounts.get(candidate.id) ?? 0 })}
              </button>
            ))}
          </div>
        ) : null}
        <span className="board-bar__spacer" />
        <span
          className={`board-waiting${waiting === 0 ? ' board-waiting--none' : ''}`}
          data-testid="board-waiting"
        >
          {t('plan.waiting', { count: waiting })}
        </span>
        <IconButton
          icon="offer"
          label={t('offer.open')}
          variant="secondary"
          onClick={() => {
            setOfferOpen(true);
          }}
        />
        {spaces.length === 0 ? null : (
          <div className="board-views" role="group" aria-label={t('plan.views')}>
            {(['plan', 'list'] as const).map((option) => (
              <button
                key={option}
                type="button"
                className="board-view"
                aria-pressed={view === option}
                onClick={() => {
                  setChosenView(option);
                  setSelectedTable(null);
                }}
              >
                {t(`plan.view.${option}`)}
              </button>
            ))}
          </div>
        )}
        <span
          className={`connection connection--${board.connection}`}
          role="status"
          data-testid="connection"
          data-state={board.connection}
        >
          {t(`connection.${board.connection}`)}
        </span>
        <IconButton
          icon="refresh"
          label={t('refresh')}
          iconOnly
          variant="secondary"
          onClick={board.refresh}
        />
        <IconButton
          icon={soundOn ? 'bell' : 'bell-off'}
          label={soundOn ? t('soundOff') : t('soundOn')}
          iconOnly
          variant="secondary"
          aria-pressed={soundOn}
          onClick={() => void toggleSound()}
        />
        {board.lastSync === null && !wakeLock ? null : (
          <span className="meta board-bar__meta">
            {board.lastSync === null
              ? null
              : t('lastUpdate', {
                  time: displayTime(new Date(board.lastSync).toISOString(), timeZone),
                })}
            {wakeLock ? <span>{t('wakeLock')}</span> : null}
          </span>
        )}
      </div>

      {alarmCount === 0 ? null : (
        <Alert tone="danger" live="alert" className="board-notice">
          <strong>{t('alarm', { count: alarmCount })}</strong>
        </Alert>
      )}
      {venue?.orderingEnabled === false ? (
        <Alert tone="warning" className="board-notice">
          {t('orderingPaused')}
        </Alert>
      ) : null}
      {board.connection === 'connected' ? null : (
        <Alert tone="warning" className="board-notice">
          {t(`connection.${board.connection}`)}
        </Alert>
      )}
      {offerOpen ? null : availabilityNotice}
      {feedback?.tone === 'danger' ? (
        <Alert
          tone="danger"
          live="alert"
          className="board-notice"
          closeLabel={t('closeMessage')}
          onClose={() => {
            setFeedback(null);
          }}
        >
          {feedback.text}
        </Alert>
      ) : null}
      {/* Done: a toast that moves nothing and goes by itself; errors stay above. */}
      <Toast message={feedback?.tone === 'success' ? feedback.text : null} />
      {board.loadError === null && venueError === null ? null : (
        <Alert tone="danger" className="board-notice">
          {errorText(board.loadError ?? venueError)}
        </Alert>
      )}
      {view === 'plan' ? null : <p className="meta board-notice">{t('notReceipt')}</p>}

      {!board.loaded || view === null ? (
        <p role="status">{t('connection.connecting')}</p>
      ) : view === 'plan' && plans.value !== null && space !== undefined ? (
        <section id="board-space-panel" role="tabpanel" aria-labelledby={`board-space-${space.id}`}>
          <BoardPlan
            published={plans.value}
            space={space}
            states={tables}
            now={now}
            selectedTableId={selectedTable}
            onSelectTable={setSelectedTable}
            renderOrder={(order) => card(order, true)}
          />
        </section>
      ) : (
        <>
          <div className="board">
            {ACTIVE_COLUMNS.map((column) => (
              <section
                key={column}
                className="board-column"
                aria-labelledby={`column-${column}`}
                data-column={column}
              >
                <h2 id={`column-${column}`}>
                  <span>{t(`columns.${column}`)}</span>
                  <span>{lists.active[column].length}</span>
                </h2>
                {lists.active[column].length === 0 ? (
                  <p className="meta">{t('empty')}</p>
                ) : (
                  <ol>{lists.active[column].map((order) => card(order))}</ol>
                )}
              </section>
            ))}
          </div>
          <section className="finished" aria-labelledby="column-finished" data-column="finished">
            <h2 id="column-finished">{t('columns.finished')}</h2>
            {lists.finished.length === 0 ? (
              <p className="meta">{t('empty')}</p>
            ) : (
              <ol>{lists.finished.map((order) => card(order))}</ol>
            )}
          </section>
        </>
      )}

      <OfferPanel
        venueId={venueId}
        open={offerOpen}
        revision={`${String(offerChanged)}/${String(board.lastSync)}`}
        notice={availabilityNotice}
        onChange={availability.change}
        onClose={() => {
          setOfferOpen(false);
        }}
      />
      <CancelDialog
        order={cancelling}
        busy={cancelling !== null && busyOrder === cancelling.id}
        onConfirm={confirmCancel}
        onClose={() => {
          setCancelling(null);
        }}
      />
    </div>
  );
}
