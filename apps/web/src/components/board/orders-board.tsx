'use client';

import { Alert, Button } from '@tableflow/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_TIME_ZONE } from '../../i18n/locales.ts';
import { AlarmSound } from '../../lib/alarm-sound.ts';
import { type StaffOrder, type TransitionTarget, type Venue, api, call } from '../../lib/api.ts';
import { ACTIVE_COLUMNS, alarmingOrders, boardStatus, columns } from '../../lib/board.ts';
import { displayTime } from '../../lib/format.ts';
import { ROUTES, withNext } from '../../lib/navigation.ts';
import { useNow } from '../../lib/use-now.ts';
import { useOrdersBoard } from '../../lib/use-orders-board.ts';
import { useProductAvailability } from '../../lib/use-product-availability.ts';
import type { RealtimeEndCode } from '../../lib/use-realtime-socket.ts';
import { useWakeLock } from '../../lib/use-wake-lock.ts';
import { useErrorText } from '../error-text.tsx';
import { CancelDialog } from './cancel-dialog.tsx';
import { OfferPanel } from './offer-panel.tsx';
import { OrderCard } from './order-card.tsx';

/** How often the alarm sounds while something waits (ms). */
const ALARM_REPEAT_MS = 4000;

type Target = TransitionTarget;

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
  const onProductChanged = useCallback(() => {
    setOfferChanged((n) => n + 1);
  }, []);
  const board = useOrdersBoard(venueId, onEnded, onProductChanged);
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
  const view = useMemo(() => columns(state, now), [state, now]);
  const alarming = alarmingOrders(state, now, alertSeconds);
  const alarmCount = alarming.length;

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

  const card = (order: StaffOrder) => (
    <li key={order.id}>
      <OrderCard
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
    <div>
      <div className="board-status board-notice">
        <span
          className={`connection connection--${board.connection}`}
          role="status"
          data-testid="connection"
          data-state={board.connection}
        >
          {t(`connection.${board.connection}`)}
        </span>
        {board.lastSync === null ? null : (
          <span className="meta">
            {t('lastUpdate', {
              time: displayTime(new Date(board.lastSync).toISOString(), timeZone),
            })}
          </span>
        )}
        <Button variant="secondary" onClick={board.refresh}>
          {t('refresh')}
        </Button>
        <Button variant="secondary" aria-pressed={soundOn} onClick={() => void toggleSound()}>
          {soundOn ? t('soundOff') : t('soundOn')}
        </Button>
        <Button
          variant="secondary"
          onClick={() => {
            setOfferOpen(true);
          }}
        >
          {t('offer.open')}
        </Button>
        <Link className="tf-button tf-button--secondary" href={ROUTES.floorPlan(venueId)}>
          {t('floorPlan')}
        </Link>
        {wakeLock ? <span className="meta">{t('wakeLock')}</span> : null}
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
      {feedback === null ? null : (
        <Alert
          tone={feedback.tone}
          live={feedback.tone === 'danger' ? 'alert' : 'status'}
          className="board-notice"
        >
          {feedback.text}
        </Alert>
      )}
      {board.loadError === null && venueError === null ? null : (
        <Alert tone="danger" className="board-notice">
          {errorText(board.loadError ?? venueError)}
        </Alert>
      )}
      <p className="meta board-notice">{t('notReceipt')}</p>

      {!board.loaded ? (
        <p role="status">{t('connection.connecting')}</p>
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
                  <span>{view.active[column].length}</span>
                </h2>
                {view.active[column].length === 0 ? (
                  <p className="meta">{t('empty')}</p>
                ) : (
                  <ol>{view.active[column].map(card)}</ol>
                )}
              </section>
            ))}
          </div>
          <section className="finished" aria-labelledby="column-finished" data-column="finished">
            <h2 id="column-finished">{t('columns.finished')}</h2>
            {view.finished.length === 0 ? (
              <p className="meta">{t('empty')}</p>
            ) : (
              <ol>{view.finished.map(card)}</ol>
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
