'use client';

import { isStaleKitchenOrder } from '@tableflow/shared';
import { Alert, AppShell, Badge, Button, IconButton, Wordmark } from '@tableflow/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_TIME_ZONE } from '../../i18n/locales.ts';
import { AlarmSound } from '../../lib/alarm-sound.ts';
import { type Me, type StaffOrder, type Venue, api, call } from '../../lib/api.ts';
import { displayTime } from '../../lib/format.ts';
import {
  KITCHEN_COLUMNS,
  type KitchenOrder,
  kitchenColumns,
  kitchenStep,
  newToPrepare,
} from '../../lib/kitchen.ts';
import { ROUTES, withNext } from '../../lib/navigation.ts';
import { useNow } from '../../lib/use-now.ts';
import { useOrdersBoard } from '../../lib/use-orders-board.ts';
import type { RealtimeEndCode } from '../../lib/use-realtime-socket.ts';
import { useWakeLock } from '../../lib/use-wake-lock.ts';
import { useErrorText } from '../error-text.tsx';
import { SoundOffBanner } from '../sound-off-banner.tsx';
import { StaffAccount } from '../staff-shell.tsx';

/**
 * The kitchen screen (A-205 phase 2d): a tablet in the kitchen, 1024×768 and
 * up. Three columns (Za pripremu, U pripremi, Spremno), large cards, one large
 * button each. The notes are where allergies are written: shown as warnings.
 * A venue without the kitchen flow has no kitchen screen.
 */
export function KitchenScreenView({
  venueId,
  me,
  title,
}: {
  readonly venueId: string;
  readonly me: Me;
  readonly title: string;
}) {
  const t = useTranslations('kitchen');
  const errorText = useErrorText();
  const [venue, setVenue] = useState<Venue | null>(null);
  const [venueError, setVenueError] = useState<unknown>(null);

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

  if (venueError !== null) {
    return (
      <main className="kitchen-page">
        <Alert tone="danger" live="alert">
          {errorText(venueError)}
        </Alert>
      </main>
    );
  }
  if (venue === null) return <main className="kitchen-page" aria-busy="true" />;
  if (!venue.features.includes('kitchen_flow')) {
    return (
      <main className="kitchen-page">
        <h1>{title}</h1>
        <Alert tone="info">{t('noKitchen')}</Alert>
        <p>
          <Link href={ROUTES.orders(venueId)}>{t('toBoard')}</Link>
        </p>
      </main>
    );
  }
  return (
    <KitchenBoard
      venueId={venueId}
      timeZone={venue.timezone}
      viewer={{ kind: 'staff', me }}
      title={title}
    />
  );
}

/** Who looks at the kitchen screen: a member, or a paired kitchen device (A-205 phase 2e). */
export type KitchenViewer =
  { readonly kind: 'staff'; readonly me: Me } | { readonly kind: 'device'; readonly name: string };

export function KitchenBoard({
  venueId,
  timeZone: venueTimeZone,
  viewer,
  title,
}: {
  readonly venueId: string;
  readonly timeZone: string;
  readonly viewer: KitchenViewer;
  readonly title: string;
}) {
  const t = useTranslations('kitchen');
  const tb = useTranslations('board');
  const errorText = useErrorText();
  const router = useRouter();
  const now = useNow(30_000);
  const timeZone = venueTimeZone || DEFAULT_TIME_ZONE;
  // Anyone else who takes a kitchen step (OWNER, MANAGER) is marked outside the kitchen.
  // A paired device IS the kitchen.
  const isKitchen =
    viewer.kind === 'device' ||
    viewer.me.memberships.find((membership) => membership.venueId === venueId)?.role === 'KITCHEN';
  const wakeLock = useWakeLock(true);
  const sound = useRef<AlarmSound | null>(null);
  const [soundOn, setSoundOn] = useState(false);
  const [busyOrder, setBusyOrder] = useState<string | null>(null);
  const [failure, setFailure] = useState<unknown>(null);

  const device = viewer.kind === 'device';
  const onEnded = useCallback(
    (code: RealtimeEndCode) => {
      // A device that was revoked or timed out: its own page says so.
      if (device) {
        router.replace(`${ROUTES.deviceKitchen}?ended=1`);
        return;
      }
      const here = ROUTES.kitchen(venueId);
      if (code === 'UNAUTHENTICATED' || code === 'SESSION_EXPIRED') {
        router.replace(withNext(ROUTES.login, here));
      } else if (code === 'MFA_REQUIRED') {
        router.replace(withNext(ROUTES.mfaVerify, here));
      } else if (code === 'FORBIDDEN' || code === 'NOT_FOUND') {
        router.replace(ROUTES.venuesAccessEnded);
      }
    },
    [router, venueId, device],
  );
  const board = useOrdersBoard(venueId, onEnded, undefined, 'kitchen');
  const orders = board.orders as ReadonlyMap<string, KitchenOrder>;
  const columns = useMemo(() => kitchenColumns(orders.values()), [orders]);

  // A new order to prepare sounds once (after one tap: browsers block autoplay).
  const known = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!board.loaded) return;
    const fresh = newToPrepare(known.current ?? new Set(), orders.values());
    if (known.current !== null && fresh.length > 0 && soundOn) sound.current?.beep();
    known.current = new Set([...(known.current ?? []), ...fresh]);
  }, [orders, board.loaded, soundOn]);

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
      setSoundOn(running);
    });
    setSoundOn(await sound.current.unlock());
  };

  const step = async (order: StaffOrder) => {
    const to = kitchenStep(order);
    if (to === null) return;
    setBusyOrder(order.id);
    setFailure(null);
    try {
      await board.transition(order, to);
    } catch (error) {
      setFailure(error);
    } finally {
      setBusyOrder(null);
    }
  };

  return (
    <AppShell
      rail
      className="kitchen-shell"
      brand={
        <Link href={ROUTES.venues} aria-label={tb('home')}>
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
            {tb(`connection.${board.connection}`)}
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
          {viewer.kind === 'staff' ? (
            <StaffAccount me={viewer.me} />
          ) : (
            <span className="kitchen-device" data-testid="kitchen-device">
              {viewer.name}
            </span>
          )}
        </>
      }
    >
      <div className="kitchen">
        <SoundOffBanner soundOn={soundOn} onTurnOn={() => void toggleSound()} />
        {board.connection === 'connected' ? null : (
          <Alert tone="warning" live="status" className="board-notice">
            <span data-testid="kitchen-offline">{t('offline')}</span>
            {board.lastSync === null
              ? null
              : ` · ${t('lastUpdate', {
                  time: displayTime(new Date(board.lastSync).toISOString(), timeZone),
                })}`}
          </Alert>
        )}
        {board.loadError === null ? null : (
          <Alert tone="danger" live="alert" className="board-notice">
            {errorText(board.loadError)}
          </Alert>
        )}
        {failure === null ? null : (
          <Alert
            tone="danger"
            live="alert"
            className="board-notice"
            closeLabel={tb('closeMessage')}
            onClose={() => {
              setFailure(null);
            }}
          >
            {errorText(failure)}
          </Alert>
        )}
        <div className="kitchen-columns">
          {KITCHEN_COLUMNS.map((column) => (
            <section
              key={column}
              className="kitchen-column"
              data-column={column}
              aria-labelledby={`kitchen-${column}`}
            >
              <h2 id={`kitchen-${column}`}>
                {t(`column.${column}`)} <Badge>{columns[column].length}</Badge>
              </h2>
              {columns[column].length === 0 ? (
                <p className="muted">{t('empty')}</p>
              ) : (
                <ul className="kitchen-cards">
                  {columns[column].map((order) => (
                    <li key={order.id}>
                      <KitchenCard
                        order={order}
                        isKitchen={isKitchen}
                        busy={busyOrder === order.id}
                        stale={isStaleKitchenOrder(
                          { status: order.status, kitchenFlow: true, createdAt: order.createdAt },
                          now,
                        )}
                        timeZone={timeZone}
                        onStep={() => void step(order)}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      </div>
    </AppShell>
  );
}

function KitchenCard({
  order,
  isKitchen,
  busy,
  stale,
  timeZone,
  onStep,
}: {
  readonly order: KitchenOrder;
  readonly isKitchen: boolean;
  readonly busy: boolean;
  readonly stale: boolean;
  readonly timeZone: string;
  readonly onStep: () => void;
}) {
  const t = useTranslations('kitchen');
  const to = kitchenStep(order);
  const accepted = order.acceptedAt ?? order.createdAt;
  return (
    <article
      className="kitchen-card"
      data-testid="kitchen-card"
      data-number={order.number}
      aria-label={t('order', { number: order.number })}
    >
      <header className="kitchen-card__head">
        <strong className="kitchen-card__number">{t('order', { number: order.number })}</strong>
        <span>{order.table.name ?? t('table', { table: order.table.number })}</span>
        <span className="muted">{t('accepted', { time: displayTime(accepted, timeZone) })}</span>
        {stale ? <Badge tone="warning">{t('stale')}</Badge> : null}
      </header>
      {order.guestNote === null ? null : (
        <Alert tone="warning" className="kitchen-note">
          <span data-testid="kitchen-order-note">
            <strong>{t('orderNote')}:</strong> {order.guestNote}
          </span>
        </Alert>
      )}
      <ul className="kitchen-lines">
        {order.items.map((line) => (
          <li key={line.id} data-testid="kitchen-line">
            <span className="kitchen-line__name">
              <strong>{line.quantity}×</strong> {line.productName}
            </span>
            {line.modifiers.length === 0 ? null : (
              <span className="kitchen-line__mods">
                {line.modifiers.map((modifier) => modifier.name).join(', ')}
              </span>
            )}
            {line.note === null ? null : (
              <span className="kitchen-line__note" data-testid="kitchen-line-note">
                <strong>{t('lineNote')}:</strong> {line.note}
              </span>
            )}
          </li>
        ))}
      </ul>
      {to === null ? (
        order.status === 'READY' ? (
          <p className="muted">{t('waitingWaiter')}</p>
        ) : null
      ) : (
        <Button className="kitchen-card__step" busy={busy} onClick={onStep}>
          {isKitchen
            ? t(`step.${to as 'IN_PREPARATION' | 'READY'}`)
            : t('outsideKitchen', { action: t(`step.${to as 'IN_PREPARATION' | 'READY'}`) })}
        </Button>
      )}
    </article>
  );
}
