'use client';

import { Alert, Badge, Icon } from '@tableflow/ui';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Suspense } from 'react';
import { useErrorText } from '../../../../components/error-text.tsx';
import { GUEST_ROUTES, GuestShell } from '../../../../components/guest/guest-shell.tsx';
import type { GuestOrder } from '../../../../lib/api.ts';
import { displayMoney, displayTime } from '../../../../lib/format.ts';
import { DEFAULT_TIME_ZONE } from '../../../../i18n/locales.ts';
import {
  KITCHEN_STEPS,
  guestCancelMessage,
  guestStatus,
  isOpen,
} from '../../../../lib/guest/order-status.ts';
import { useGuestOrder } from '../../../../lib/guest/use-guest-orders.ts';

/**
 * One order of the guest: just sent (Figma 10, `?placed=1`) or followed (11).
 * Only our steps: sent, then accepted, or cancelled as the end.
 */
export default function GuestOrderPage() {
  const t = useTranslations('guest.orders');
  return (
    <GuestShell title={t('heading')} payNote={false}>
      {() => (
        <Suspense>
          <OrderView />
        </Suspense>
      )}
    </GuestShell>
  );
}

function OrderView() {
  const t = useTranslations('guest.orders');
  const errorText = useErrorText();
  const { orderId } = useParams<{ orderId: string }>();
  const search = useSearchParams();
  const placed = search.get('placed') === '1';
  const already = search.get('already') === '1';
  const { state, connection } = useGuestOrder(orderId);

  if (state.status === 'loading') return <p role="status">{t('loading')}</p>;
  if (state.status === 'error') {
    return (
      <Alert tone="danger" live="alert">
        {errorText(state.error)}
      </Alert>
    );
  }
  if (state.value === null) {
    return (
      <div className="tf-stack">
        <p>{t('notFound')}</p>
        <Link href={GUEST_ROUTES.orders}>{t('back')}</Link>
      </div>
    );
  }
  return placed ? (
    <OrderPlaced order={state.value} live={connection === 'connected'} />
  ) : (
    <OrderJourney order={state.value} already={already} live={connection === 'connected'} />
  );
}

const PILL_TONE = {
  PENDING: 'warning',
  CONFIRMED: 'accent',
  CANCELLED: 'danger',
  IN_PREPARATION: 'info',
  READY: 'accent',
  DELIVERED: 'neutral',
} as const;

function StatusPill({ order }: { readonly order: GuestOrder }) {
  const t = useTranslations('guest.orders');
  const status = guestStatus(order.status, order.flow);
  return (
    <Badge tone={PILL_TONE[status]} dot>
      {t(`pill.${status}`)}
    </Badge>
  );
}

/** Figma 10: received, waiting for the waiter; what comes next. */
/**
 * Why it was cancelled, as the code's sentence (A-201). The staff's own text
 * is never part of the guest's order, so it cannot appear here.
 */
function CancelReason({ order }: { readonly order: GuestOrder }) {
  const tc = useTranslations('cancelReason');
  if (guestStatus(order.status) !== 'CANCELLED') return null;
  return (
    <Alert tone="warning">
      <span data-testid="guest-cancel-reason">
        {tc(guestCancelMessage(order.cancelReasonCode))}
      </span>
    </Alert>
  );
}

function OrderPlaced({ order, live }: { readonly order: GuestOrder; readonly live: boolean }) {
  const t = useTranslations('guest.orders');
  return (
    <div
      className="tf-stack guest-placed"
      data-testid="guest-order-detail"
      data-status={order.status}
    >
      <span className="guest-placed__check" aria-hidden="true">
        <Icon name="check" size={32} />
      </span>
      <h1 className="tf-display guest-page-title">{t('placedTitle')}</h1>
      <p className="muted">{t('placedIntro')}</p>
      <div>
        <StatusPill order={order} />
      </div>
      {/* Announced to screen readers whenever it changes. */}
      <p role="status" className="tf-visually-hidden" data-testid="guest-order-status">
        {t(`status.${guestStatus(order.status, order.flow)}`)}
      </p>
      <CancelReason order={order} />
      <OrderCard order={order} />
      <LiveLine order={order} live={live} />
      <section className="tf-card tf-card--sand guest-next" aria-labelledby="next-title">
        <span className="guest-next__icon" aria-hidden="true">
          <Icon name="clock" />
        </span>
        <div>
          <h2 id="next-title">{t('nextTitle')}</h2>
          <p className="muted">{t('nextBody')}</p>
        </div>
      </section>
      <Link
        className="tf-button tf-button--primary tf-button--block"
        href={GUEST_ROUTES.order(order.id)}
      >
        <Icon name="forward" />
        {t('track')}
      </Link>
      <Link className="tf-button tf-button--secondary tf-button--block" href={GUEST_ROUTES.menu}>
        {t('backToMenu')}
      </Link>
    </div>
  );
}

/** Figma 11: where the order is, on our two steps, live. */
function OrderJourney({
  order,
  already,
  live,
}: {
  readonly order: GuestOrder;
  readonly already: boolean;
  readonly live: boolean;
}) {
  const t = useTranslations('guest.orders');
  const status = guestStatus(order.status, order.flow);
  const accepted = status !== 'PENDING' && status !== 'CANCELLED';
  const time = displayTime(order.createdAt, DEFAULT_TIME_ZONE);
  return (
    <div className="tf-stack" data-testid="guest-order-detail" data-status={order.status}>
      {already ? <Alert tone="info">{t('already')}</Alert> : null}
      <div className="guest-journey__head">
        <h1 className="guest-journey__title">{t('order', { number: order.number })}</h1>
        <StatusPill order={order} />
      </div>
      <div className={`guest-journey__hero guest-journey__hero--${status.toLowerCase()}`}>
        <p className="tf-eyebrow">{t('journey')}</p>
        {/* Announced to screen readers whenever it changes. */}
        <p
          role="status"
          className="tf-display guest-journey__status"
          data-testid="guest-order-status"
        >
          {t(`status.${status}`)}
        </p>
      </div>
      <ol className="guest-timeline" aria-label={t('progress')}>
        <li data-state="done">
          <span className="guest-timeline__dot" aria-hidden="true">
            <Icon name="check" size={16} />
          </span>
          <span>
            <strong>{t('stepSent')}</strong>
            <span className="muted">{t('stepSentBody', { time })}</span>
          </span>
        </li>
        {status === 'CANCELLED' ? (
          <li data-state="cancelled" aria-current="step">
            <span className="guest-timeline__dot" aria-hidden="true">
              <Icon name="close" size={16} />
            </span>
            <span>
              <strong>{t('stepCancelled')}</strong>
              <span className="muted">{t('stepCancelledBody')}</span>
            </span>
          </li>
        ) : (
          <li
            data-state={accepted ? 'done' : 'waiting'}
            aria-current={status === 'CONFIRMED' ? 'step' : undefined}
          >
            <span className="guest-timeline__dot" aria-hidden="true">
              <Icon name={accepted ? 'check' : 'clock'} size={16} />
            </span>
            <span>
              <strong>{t('stepAccepted')}</strong>
              <span className="muted">{accepted ? t('stepAcceptedBody') : t('stepWaiting')}</span>
            </span>
          </li>
        )}
        {/* A-205 phase 2: a kitchen order's further steps. A café order has none. */}
        {order.flow === 'kitchen' && status !== 'CANCELLED'
          ? KITCHEN_STEPS.map((step, index) => {
              const reached = KITCHEN_STEPS.indexOf(status as (typeof KITCHEN_STEPS)[number]);
              const done = reached >= index;
              return (
                <li
                  key={step}
                  data-state={done ? 'done' : 'waiting'}
                  aria-current={reached === index ? 'step' : undefined}
                  data-testid={`guest-step-${step}`}
                >
                  <span className="guest-timeline__dot" aria-hidden="true">
                    <Icon name={done ? 'check' : 'clock'} size={16} />
                  </span>
                  <span>
                    <strong>{t(`kitchenStep.${step}`)}</strong>
                    <span className="muted">{t(`kitchenStepBody.${step}`)}</span>
                  </span>
                </li>
              );
            })
          : null}
      </ol>
      <CancelReason order={order} />
      <OrderCard order={order} />
      <LiveLine order={order} live={live} />
      <Link className="tf-button tf-button--secondary tf-button--block" href={GUEST_ROUTES.menu}>
        {t('orderMore')}
      </Link>
      <Link className="tf-button tf-button--ghost tf-button--block" href={GUEST_ROUTES.orders}>
        {t('back')}
      </Link>
    </div>
  );
}

/** Live, or (while the socket is down) read every 15 s: said while the order is open. */
function LiveLine({ order, live }: { readonly order: GuestOrder; readonly live: boolean }) {
  const t = useTranslations('guest.orders');
  if (!isOpen(order.status)) return null;
  return (
    <p className="muted guest-live">
      {live ? (
        <>
          <span className="guest-live__dot" aria-hidden="true" />
          {t('liveUpdated')}
        </>
      ) : (
        t('notLive')
      )}
    </p>
  );
}

function OrderCard({ order }: { readonly order: GuestOrder }) {
  const t = useTranslations('guest.orders');
  const tg = useTranslations('guest');
  return (
    <section aria-labelledby="items-title" className="tf-card guest-order-card">
      <div className="guest-order-card__head">
        <div>
          <h2 id="items-title" className="tf-eyebrow">
            {t('yourOrder')}
          </h2>
          <p className="guest-order-card__number" data-testid="guest-order-number">
            #{order.number}
          </p>
        </div>
        <span className="muted">
          {t('placedAt', { time: displayTime(order.createdAt, DEFAULT_TIME_ZONE) })}
        </span>
      </div>
      <ul className="order-lines guest-order-card__lines">
        {order.items.map((line, index) => (
          <li key={index}>
            <span>
              <strong>{line.quantity}×</strong> {line.productName}
              {line.modifiers.length === 0 ? null : (
                <span className="muted guest-order-card__mods">
                  {line.modifiers.map((m) => m.name).join(' · ')}
                </span>
              )}
              {line.note === null ? null : (
                <span className="muted guest-order-card__mods line-note" data-testid="line-note">
                  <span className="tf-visually-hidden">{t('lineNote')}: </span>
                  {line.note}
                </span>
              )}
            </span>
            <span>{displayMoney(line.lineTotalGross, order.currency)}</span>
          </li>
        ))}
      </ul>
      {order.guestNote === null ? null : (
        <p className="guest-note">
          <Icon name="note" />
          <span>
            <span className="tf-visually-hidden">{t('note')}: </span>
            {order.guestNote}
          </span>
        </p>
      )}
      <div className="cart-total">
        <span>{t('total')}</span>
        <span>{displayMoney(order.totalGross, order.currency)}</span>
      </div>
      <p className="guest-summary__pay">
        <Icon name="info" />
        <span>{tg('payShort')}</span>
      </p>
    </section>
  );
}
