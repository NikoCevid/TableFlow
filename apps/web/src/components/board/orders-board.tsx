'use client';

import { businessDate } from '@tableflow/shared';
import {
  Alert,
  AppShell,
  Button,
  Icon,
  IconButton,
  StatCard,
  Toast,
  Wordmark,
} from '@tableflow/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_TIME_ZONE } from '../../i18n/locales.ts';
import { ConfirmDialog } from '../admin/confirm-dialog.tsx';
import { AlarmSound } from '../../lib/alarm-sound.ts';
import {
  type Me,
  type StaffOrder,
  type TransitionTarget,
  type Venue,
  api,
  call,
  ifMatch,
} from '../../lib/api.ts';
import { newBySpace, tableStates, waitingForAcceptance } from '../../lib/board-tables.ts';
import {
  FINISH_UNDO_MS,
  type PendingFinish,
  finishOrderIds,
  heldMs,
  pressedFinish,
  withPendingFinishes,
} from '../../lib/board-finish.ts';
import {
  ACTIVE_COLUMNS,
  type TableGroup,
  acceptTicket,
  alarmingOrders,
  boardStatus,
  columns,
  type SoundLedger,
  ticketSounds,
} from '../../lib/board.ts';
import { useFormat } from '../../lib/use-format.ts';
import { ROUTES, homeFor, withNext } from '../../lib/navigation.ts';
import { signInAgain } from '../../lib/use-staff-session.ts';
import { useNow } from '../../lib/use-now.ts';
import { type VenueChange, useOrdersBoard } from '../../lib/use-orders-board.ts';
import { useProductAvailability } from '../../lib/use-product-availability.ts';
import { usePublishedPlans } from '../../lib/use-published-plans.ts';
import type { RealtimeEndCode } from '../../lib/use-realtime-socket.ts';
import { useWakeLock } from '../../lib/use-wake-lock.ts';
import { useErrorText } from '../error-text.tsx';
import { SoundOffBanner } from '../sound-off-banner.tsx';
import { StaffAccount } from '../staff-shell.tsx';
import { BoardPlan } from './board-plan.tsx';
import { type CancelChoice, CancelDialog } from './cancel-dialog.tsx';
import { OfferPanel } from './offer-panel.tsx';
import { OrderCard } from './order-card.tsx';
import { type FailedOrder, TableAccepted, TableTicket } from './table-ticket.tsx';

/** How long a success message shows (ms). */
const TOAST_MS = 3000;

type Target = TransitionTarget;
type View = 'plan' | 'list';

/**
 * The waiter's board (A-191 c, Figma 01-04): the AppShell with the venue, the
 * live state, the alarm's bell and the person on top; Tlocrt, Popis and Ponuda
 * on the side; the counts; the plan with a table's panel, or the two columns.
 */
export function OrdersBoardView({
  venueId,
  me,
  title,
}: {
  readonly venueId: string;
  readonly me: Me;
  /** "Kafić Demo · Narudžbe": the page's heading. */
  readonly title: string;
}) {
  const { displayTime } = useFormat();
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
  const plans = usePublishedPlans(venueId);
  const refreshPlans = plans.refresh;
  const [chosenView, setChosenView] = useState<View | null>(null);
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [selectedTable, setSelectedTable] = useState<string | null>(null);

  const onEnded = useCallback(
    (code: RealtimeEndCode) => {
      const here = ROUTES.orders(venueId);
      if (code === 'UNAUTHENTICATED' || code === 'SESSION_EXPIRED') {
        router.replace(signInAgain(here));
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
  // The venue itself (whole-venue pause, A-213) is read again when it changes.
  const [venueRevision, setVenueRevision] = useState(0);
  const onVenueChange = useCallback(
    (change: VenueChange) => {
      if (change === 'product' || change === 'reload') setOfferChanged((n) => n + 1);
      if (change === 'venue' || change === 'reload') setVenueRevision((n) => n + 1);
      // A new layout, or a table paused elsewhere, shows at once, without a reload of the page.
      if (change !== 'product') refreshPlans();
    },
    [refreshPlans],
  );
  // The venue's business day: "Završeno" is today's (A-212 C).
  const today =
    venue === null
      ? null
      : businessDate(new Date(now), venue.timezone, venue.businessDayCutoffMinutes);
  const board = useOrdersBoard(venueId, onEnded, onVenueChange, today);
  // "Dovršeno" pressed and not yet answered (A-214, 3): shown as done meanwhile.
  const [pendingFinishes, setPendingFinishes] = useState<readonly PendingFinish[]>([]);
  const shownOrders = useMemo(
    () => withPendingFinishes(board.orders, pendingFinishes),
    [board.orders, pendingFinishes],
  );

  // Pause or resume ordering on one table from its panel (A-212 B). Hidden
  // for a role without `table.ordering`; the server checks it again.
  const permissions =
    me.memberships.find((membership) => membership.venueId === venueId)?.permissions ?? [];
  const mayPause = permissions.includes('table.ordering');
  // "Dovršeno" (A-212 C): hidden for a role that may not move orders; the server checks it again.
  const mayFinish = permissions.includes('order.transition');
  // "Zaustavi naručivanje" for the whole venue (A-213, 9): waiter and owner.
  const mayPauseVenue = permissions.includes('venue.ordering');
  const [venuePause, setVenuePause] = useState<{ busy: boolean; error: unknown } | null>(null);
  const confirmVenueOrdering = async (current: Venue) => {
    setVenuePause({ busy: true, error: null });
    try {
      const updated = await call(
        api().PUT('/api/v1/venues/{venueId}/ordering', {
          params: { path: { venueId }, header: { 'If-Match': ifMatch(current.version) } },
          body: { orderingEnabled: !current.orderingEnabled },
        }),
      );
      setVenue(updated);
      setVenuePause(null);
      setFeedback({
        tone: 'success',
        text: updated.orderingEnabled ? t('venueOrdering.resumed') : t('venueOrdering.paused'),
      });
    } catch (error) {
      setVenuePause({ busy: false, error });
      // A stale version: read the venue again so the next try is current.
      setVenueRevision((n) => n + 1);
    }
  };
  const [pausing, setPausing] = useState(false);
  const setOrdering = async (
    table: { id: string; number: string; version: number },
    enabled: boolean,
  ) => {
    setPausing(true);
    setFeedback(null);
    try {
      await call(
        api().PUT('/api/v1/venues/{venueId}/tables/{tableId}/ordering', {
          params: {
            path: { venueId, tableId: table.id },
            header: { 'If-Match': ifMatch(table.version) },
          },
          body: { orderingEnabled: enabled },
        }),
      );
      setFeedback({
        tone: 'success',
        text: enabled
          ? t('plan.panel.resumed', { number: table.number })
          : t('plan.panel.paused', { number: table.number }),
      });
    } catch (error) {
      setFeedback({ tone: 'danger', text: errorText(error) });
    } finally {
      setPausing(false);
      refreshPlans();
    }
  };
  /** A-213 B15: the guests now at this table may order without the location check. */
  const locationPass = async (table: { id: string; number: string }) => {
    setPausing(true);
    setFeedback(null);
    try {
      const passed = await call(
        api().POST('/api/v1/venues/{venueId}/tables/{tableId}/location-pass', {
          params: { path: { venueId, tableId: table.id } },
        }),
      );
      setFeedback({
        tone: 'success',
        text: t('plan.panel.locationPassed', { number: table.number, count: passed.sessions }),
      });
    } catch (error) {
      setFeedback({ tone: 'danger', text: errorText(error) });
    } finally {
      setPausing(false);
    }
  };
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
  }, [venueId, venueRevision]);

  const alertSeconds = venue?.unacknowledgedAlertSeconds ?? 60;
  const timeZone = venue?.timezone ?? DEFAULT_TIME_ZONE;
  const state = useMemo(
    () => ({ orders: shownOrders, loaded: board.loaded }),
    [shownOrders, board.loaded],
  );
  const lists = useMemo(() => columns(state, today), [state, today]);
  const alarming = alarmingOrders(state, now, alertSeconds);
  const alarmCount = alarming.length;
  const tables = useMemo(() => tableStates(shownOrders.values()), [shownOrders]);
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

  // ONCE PER TICKET (A-213, 10): a new ticket rings at once, on the list and
  // on the plan alike; one that has waited too long rings once, then every 2
  // minutes until it is dealt with. Rings that fall together are one ring.
  const ledger = useRef<SoundLedger | null>(null);
  useEffect(() => {
    const result = ticketSounds(ledger.current, state, now, alertSeconds);
    ledger.current = result.ledger;
    if (soundOn && result.cues.length > 0) {
      sound.current?.ring();
      // The end-to-end tests count the rings per ticket: only where they asked for it.
      (window as { tableflowRings?: unknown[] }).tableflowRings?.push(...result.cues);
    }
  }, [state, now, alertSeconds, soundOn]);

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
  const confirmCancel = (order: StaffOrder, choice: CancelChoice) => {
    void act(order, () => board.transition(order, 'CANCELLED', choice)).then((ok) => {
      if (ok) setCancelling(null);
    });
  };

  // "Prihvati" for a table's ticket (A-212 C, 9): each order on its own; one
  // that fails is marked on its card and named, the others stay accepted.
  const [busyTable, setBusyTable] = useState<string | null>(null);
  const [failures, setFailures] = useState<ReadonlyMap<string, ReadonlyMap<string, FailedOrder>>>(
    new Map(),
  );
  const acceptAll = async (group: TableGroup) => {
    setBusyTable(group.tableId);
    setFeedback(null);
    const failed = await acceptTicket(group.orders, (order, kind) =>
      kind === 'accept' ? board.transition(order, 'CONFIRMED') : board.acknowledge(order),
    );
    setBusyTable(null);
    const here = new Map(
      failed.map((failure) => [
        failure.orderId,
        { number: failure.number, text: errorText(failure.error) },
      ]),
    );
    setFailures((current) => {
      const next = new Map(current);
      if (here.size === 0) next.delete(group.tableId);
      else next.set(group.tableId, here);
      return next;
    });
    setFeedback(
      here.size === 0
        ? {
            tone: 'success',
            text: t('ticket.done', { number: group.number, count: group.orders.length }),
          }
        : {
            tone: 'danger',
            text: [...here.values()]
              .map((failure) =>
                t('ticket.failed', { number: failure.number, reason: failure.text }),
              )
              .join(' '),
          },
    );
  };
  /** What the last "Prihvati" of a table could not do, for the orders still on its ticket. */
  const failuresOf = (group: TableGroup): ReadonlyMap<string, FailedOrder> => {
    const all = failures.get(group.tableId);
    if (all === undefined) return new Map();
    return new Map(
      group.orders.flatMap((order) => {
        const failure = all.get(order.id);
        return failure === undefined ? [] : [[order.id, failure] as const];
      }),
    );
  };

  // "Dovršeno" for a table (A-212 C, A-214 3): no question. The table shows
  // as finished at once and "Stol N dovršen · Poništi" stays for 5 s; only
  // then is it sent (at once when the page goes to the background or closes).
  // Success is said only when the server answers; a failure puts the table
  // back. One Idempotency-Key per press.
  // The truth for the handlers below; the state above is what renders.
  const finishes = useRef<readonly PendingFinish[]>([]);
  const finishTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const dropFinish = (key: string) => {
    clearTimeout(finishTimers.current.get(key));
    finishTimers.current.delete(key);
    finishes.current = finishes.current.filter((finish) => finish.key !== key);
    setPendingFinishes(finishes.current);
  };
  const sendFinish = (key: string, keepalive = false) => {
    const finish = finishes.current.find((candidate) => candidate.key === key);
    if (finish === undefined || finish.sending) return;
    clearTimeout(finishTimers.current.get(key));
    finishTimers.current.delete(key);
    finishes.current = finishes.current.map((candidate) =>
      candidate.key === key ? { ...candidate, sending: true } : candidate,
    );
    setPendingFinishes(finishes.current);
    board
      .finishTable(
        finish.tableId,
        key,
        { orderIds: finish.orderIds, heldMs: heldMs(finish) },
        { keepalive },
      )
      .then(
        (result) => {
          // The board now holds the server's delivered orders.
          dropFinish(key);
          setFeedback({
            tone: 'success',
            text: t('finish.done', { number: finish.number, count: result.delivered.length }),
          });
        },
        (error: unknown) => {
          // Back as it was, and why.
          dropFinish(key);
          setFeedback({
            tone: 'danger',
            text: t('finish.failed', { number: finish.number, reason: errorText(error) }),
          });
        },
      );
  };
  const finishLatest = useRef(sendFinish);
  useEffect(() => {
    finishLatest.current = sendFinish;
  });
  const pressFinish = (group: TableGroup) => {
    const table = tables.get(group.tableId);
    const finish = pressedFinish(group, finishOrderIds(table?.orders ?? group.orders));
    setFeedback(null);
    finishes.current = [...finishes.current, finish];
    setPendingFinishes(finishes.current);
    finishTimers.current.set(
      finish.key,
      setTimeout(() => {
        finishLatest.current(finish.key);
      }, FINISH_UNDO_MS),
    );
  };
  const undoFinish = (key: string) => {
    const finish = finishes.current.find((candidate) => candidate.key === key);
    if (finish === undefined || finish.sending) return;
    dropFinish(key);
  };
  // Leaving the page (background, closing, another page): what is held is sent now.
  useEffect(() => {
    const flush = () => {
      for (const finish of finishes.current) {
        if (!finish.sending) finishLatest.current(finish.key, true);
      }
    };
    const onHidden = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    document.addEventListener('visibilitychange', onHidden);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, []);

  const card = (
    order: StaffOrder,
    compact = false,
    ticket?: { readonly failed: FailedOrder | undefined },
  ) => (
    <li key={order.id}>
      <OrderCard
        compact={compact}
        inTicket={ticket !== undefined}
        failed={ticket?.failed?.text ?? null}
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

  const ticket = (group: TableGroup, inPanel = false) => {
    const failed = failuresOf(group);
    return (
      <li key={group.tableId}>
        <TableTicket
          group={group}
          inPanel={inPanel}
          busy={busyTable === group.tableId}
          failures={failed}
          renderOrder={(order) => card(order, true, { failed: failed.get(order.id) })}
          onAccept={(chosen) => {
            void acceptAll(chosen);
          }}
        />
      </li>
    );
  };
  const acceptedGroup = (group: TableGroup, inPanel = false) => (
    <li key={group.tableId}>
      <TableAccepted
        group={group}
        inPanel={inPanel}
        busy={false}
        mayFinish={mayFinish}
        renderOrder={(order) => card(order, true)}
        onFinish={pressFinish}
      />
    </li>
  );
  /** One table's ticket and accepted orders, in its panel beside the plan. */
  const tablePanel = (tableId: string): ReactNode => {
    const waiting = lists.tickets.find((group) => group.tableId === tableId);
    const accepted = lists.accepted.find((group) => group.tableId === tableId);
    return (
      <ol className="board-panel__orders">
        {waiting === undefined ? null : ticket(waiting, true)}
        {accepted === undefined ? null : acceptedGroup(accepted, true)}
      </ol>
    );
  };

  const pendingCount = lists.pendingCount;
  const acceptedCount = lists.acceptedCount;
  const columnGroups = { PENDING: lists.tickets, CONFIRMED: lists.accepted } as const;
  const columnCount = (column: (typeof ACTIVE_COLUMNS)[number]) =>
    columnGroups[column].reduce((count, group) => count + group.orders.length, 0);
  const stats = (
    <div className="board-stats" role="group" aria-label={t('stats.label')}>
      <StatCard
        icon="bell"
        label={t('stats.new')}
        value={pendingCount}
        hint={t('stats.newHint', { count: pendingCount })}
        tone={pendingCount > 0 ? 'attention' : 'plain'}
        data-testid="stat-new"
      />
      <StatCard
        icon="check"
        label={t('stats.accepted')}
        value={acceptedCount}
        hint={t('stats.acceptedHint')}
        data-testid="stat-accepted"
      />
      <StatCard
        icon="plan"
        label={t('stats.tables')}
        value={tables.size}
        hint={t('stats.tablesHint')}
        data-testid="stat-tables"
      />
    </div>
  );
  const waitingPill = (
    <span
      className={`board-waiting${waiting === 0 ? ' board-waiting--none' : ''}`}
      data-testid="board-waiting"
    >
      {t('plan.waiting', { count: waiting })}
    </span>
  );
  const spaceTabs =
    view === 'plan' && spaces.length > 0 ? (
      <div role="tablist" aria-label={t('plan.spaces')} className="board-spaces">
        {spaces.map((candidate) => (
          <button
            key={candidate.id}
            type="button"
            role="tab"
            id={`board-space-${candidate.id}`}
            aria-selected={candidate.id === space?.id}
            aria-controls="board-space-panel"
            className="tf-chip board-space"
            onClick={() => {
              setSpaceId(candidate.id);
            }}
          >
            {t('plan.space', { name: candidate.name, count: newCounts.get(candidate.id) ?? 0 })}
          </button>
        ))}
      </div>
    ) : null;
  const viewIcon = { plan: 'plan', list: 'list' } as const;

  return (
    <AppShell
      rail
      className="board-shell"
      brand={
        <Link href={homeFor(me)} aria-label={t('home')}>
          <Wordmark name="TableFlow" />
        </Link>
      }
      context={
        <>
          <h1>{title}</h1>
          {board.lastSync === null && !wakeLock ? null : (
            <p className="board-bar__meta">
              {board.lastSync === null
                ? null
                : t('lastUpdate', {
                    time: displayTime(new Date(board.lastSync).toISOString(), timeZone),
                  })}
              {wakeLock ? <span> · {t('wakeLock')}</span> : null}
            </p>
          )}
        </>
      }
      actions={
        <>
          <span
            className={`connection connection--${board.connection}`}
            role="status"
            data-testid="connection"
            data-state={board.connection}
          >
            {t(`connection.${board.connection}`)}
          </span>
          <IconButton
            icon={soundOn ? 'bell' : 'bell-off'}
            label={soundOn ? t('soundOff') : t('soundOn')}
            iconOnly
            variant="ghost"
            className={soundOn ? 'board-bell board-bell--on' : 'board-bell'}
            aria-pressed={soundOn}
            onClick={() => void toggleSound()}
          />
          <IconButton
            icon="refresh"
            label={t('refresh')}
            iconOnly
            variant="ghost"
            onClick={board.refresh}
          />
          <StaffAccount me={me} />
        </>
      }
      navLabel={t('navLabel')}
      nav={
        <ul>
          {spaces.length === 0 ? (
            <li>
              <span className="tf-shell__item" aria-current="page">
                <Icon name="list" />
                <span>{t('plan.view.list')}</span>
              </span>
            </li>
          ) : (
            <li>
              <div className="board-views" role="group" aria-label={t('plan.views')}>
                {(['plan', 'list'] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    className="tf-shell__item"
                    aria-pressed={view === option}
                    onClick={() => {
                      setChosenView(option);
                      setSelectedTable(null);
                    }}
                  >
                    <Icon name={viewIcon[option]} />
                    <span>{t(`plan.view.${option}`)}</span>
                    {option === 'list' && pendingCount > 0 ? (
                      <span className="tf-shell__item__count" aria-hidden="true">
                        {pendingCount}
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>
            </li>
          )}
          <li>
            <button
              type="button"
              className="tf-shell__item"
              aria-haspopup="dialog"
              onClick={() => {
                setOfferOpen(true);
              }}
            >
              <Icon name="offer" />
              <span>{t('offer.nav')}</span>
            </button>
          </li>
          {mayPauseVenue && venue !== null ? (
            <li>
              <button
                type="button"
                className="tf-shell__item"
                aria-haspopup="dialog"
                data-testid="venue-ordering"
                data-enabled={String(venue.orderingEnabled)}
                onClick={() => {
                  setVenuePause({ busy: false, error: null });
                }}
              >
                <Icon name={venue.orderingEnabled ? 'ban' : 'check'} />
                <span>
                  {venue.orderingEnabled ? t('venueOrdering.pause') : t('venueOrdering.resume')}
                </span>
              </button>
            </li>
          ) : null}
        </ul>
      }
    >
      <div className={`board-page${view === 'plan' ? ' board-page--plan page-fill' : ''}`}>
        {alarmCount === 0 ? null : (
          <Alert tone="danger" live="alert" className="board-notice board-alarm">
            <strong>{t('alarm', { count: alarmCount })}</strong>
          </Alert>
        )}
        {venue?.orderingEnabled === false ? (
          <div data-testid="venue-paused">
            <Alert tone="danger" live="status" className="board-notice board-paused">
              <strong>{t('venueOrdering.bannerTitle')}</strong> <span>{t('orderingPaused')}</span>{' '}
              {mayPauseVenue ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setVenuePause({ busy: false, error: null });
                  }}
                >
                  {t('venueOrdering.resume')}
                </Button>
              ) : null}
            </Alert>
          </div>
        ) : null}
        <SoundOffBanner soundOn={soundOn} onTurnOn={() => void toggleSound()} />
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

        {!board.loaded || view === null ? (
          <p role="status">{t('connection.connecting')}</p>
        ) : view === 'plan' && plans.value !== null && space !== undefined ? (
          <section
            id="board-space-panel"
            role="tabpanel"
            aria-labelledby={`board-space-${space.id}`}
          >
            <BoardPlan
              published={plans.value}
              space={space}
              states={tables}
              now={now}
              alertSeconds={alertSeconds}
              selectedTableId={selectedTable}
              onSelectTable={setSelectedTable}
              renderTable={tablePanel}
              ordering={
                mayPause
                  ? {
                      busy: pausing,
                      onChange: (table, enabled) => {
                        void setOrdering(table, enabled);
                      },
                      onLocationPass:
                        venue?.locationCheck === true
                          ? (table) => {
                              void locationPass(table);
                            }
                          : undefined,
                    }
                  : undefined
              }
              header={stats}
              tools={
                <>
                  {spaceTabs}
                  <span className="board-bar__spacer" />
                  {waitingPill}
                </>
              }
            />
          </section>
        ) : (
          <>
            {stats}
            <div className="board-bar">
              <p className="meta">{t('notReceipt')}</p>
              <span className="board-bar__spacer" />
              {waitingPill}
            </div>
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
                    <span className="board-column__count">{columnCount(column)}</span>
                  </h2>
                  {columnGroups[column].length === 0 ? (
                    <p className="meta">{t('empty')}</p>
                  ) : (
                    <ol>
                      {column === 'PENDING'
                        ? lists.tickets.map((group) => ticket(group))
                        : lists.accepted.map((group) => acceptedGroup(group))}
                    </ol>
                  )}
                </section>
              ))}
            </div>
            {/* "Završeno": today's, folded away until asked for (A-212 C, 10). */}
            <details className="finished" data-column="finished" data-testid="board-finished">
              <summary>
                <h2 id="column-finished">
                  {t('columns.finished', { count: lists.finished.length })}
                </h2>
                <Icon name="down" />
              </summary>
              {lists.finished.length === 0 ? (
                <p className="meta">{t('empty')}</p>
              ) : (
                <>
                  {/* Delivered first; rejected and cancelled folded under them. */}
                  {lists.finishedDelivered.length === 0 ? null : (
                    <ol data-testid="board-finished-delivered">
                      {lists.finishedDelivered.map((order) => card(order))}
                    </ol>
                  )}
                  {lists.finishedOther.length === 0 ? null : (
                    <details
                      className="finished finished--other"
                      data-testid="board-finished-other"
                    >
                      <summary>
                        <h3>{t('columns.finishedOther', { count: lists.finishedOther.length })}</h3>
                        <Icon name="down" />
                      </summary>
                      <ol>{lists.finishedOther.map((order) => card(order))}</ol>
                    </details>
                  )}
                </>
              )}
            </details>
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
        <div className="finish-undo-region" data-testid="finish-undo">
          {pendingFinishes
            .filter((finish) => !finish.sending)
            .map((finish) => (
              <div key={finish.key} className="finish-undo" role="status">
                <span>{t('finish.undoBar', { number: finish.number })}</span>
                <Button
                  variant="secondary"
                  onClick={() => {
                    undoFinish(finish.key);
                  }}
                >
                  {t('finish.undo')}
                </Button>
              </div>
            ))}
        </div>
        {venue === null ? null : (
          <ConfirmDialog
            open={venuePause !== null}
            title={
              venue.orderingEnabled ? t('venueOrdering.pauseTitle') : t('venueOrdering.resumeTitle')
            }
            body={
              venue.orderingEnabled ? t('venueOrdering.pauseBody') : t('venueOrdering.resumeBody')
            }
            confirmLabel={
              venue.orderingEnabled
                ? t('venueOrdering.pauseConfirm')
                : t('venueOrdering.resumeConfirm')
            }
            busy={venuePause?.busy ?? false}
            error={venuePause?.error ?? null}
            onConfirm={() => void confirmVenueOrdering(venue)}
            onClose={() => {
              if (venuePause?.busy !== true) setVenuePause(null);
            }}
          />
        )}
        <CancelDialog
          order={cancelling}
          busy={cancelling !== null && busyOrder === cancelling.id}
          onConfirm={confirmCancel}
          onClose={() => {
            setCancelling(null);
          }}
        />
      </div>
    </AppShell>
  );
}
