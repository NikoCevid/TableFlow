'use client';

import { Alert } from '@tableflow/ui';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Suspense } from 'react';
import { useErrorText } from '../../../../components/error-text.tsx';
import { GUEST_ROUTES, GuestShell } from '../../../../components/guest/guest-shell.tsx';
import type { GuestOrder } from '../../../../lib/api.ts';
import { displayMoney, displayTime } from '../../../../lib/format.ts';
import { DEFAULT_TIME_ZONE } from '../../../../i18n/locales.ts';
import { GUEST_STEPS, guestStatus, isOpen, stepIndex } from '../../../../lib/guest/order-status.ts';
import { useGuestOrder } from '../../../../lib/guest/use-guest-orders.ts';

export default function GuestOrderPage() {
  return (
    <GuestShell>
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
  return (
    <OrderDetail
      order={state.value}
      placed={placed}
      already={already}
      live={connection === 'connected'}
    />
  );
}

function OrderDetail({
  order,
  placed,
  already,
  live,
}: {
  readonly order: GuestOrder;
  readonly placed: boolean;
  readonly already: boolean;
  readonly live: boolean;
}) {
  const t = useTranslations('guest.orders');
  const tg = useTranslations('guest');
  const current = stepIndex(order.status);
  return (
    <div className="tf-stack" data-testid="guest-order-detail" data-status={order.status}>
      {placed ? (
        <Alert tone="success" live="none">
          <strong>{t('placed')}</strong> {t('placedBody')}
        </Alert>
      ) : null}
      {already ? <Alert tone="info">{t('already')}</Alert> : null}
      <h1>{t('order', { number: order.number })}</h1>
      <p className="muted">{displayTime(order.createdAt, DEFAULT_TIME_ZONE)}</p>
      {/* Announced to screen readers whenever it changes. */}
      <p role="status" className="price" data-testid="guest-order-status">
        {t(`status.${guestStatus(order.status)}`)}
      </p>
      {order.status === 'CANCELLED' ? (
        <Alert tone="warning">{t('cancelled')}</Alert>
      ) : (
        <ol className="order-steps" aria-label={t('progress')}>
          {GUEST_STEPS.map((step, index) => (
            <li
              key={step}
              data-done={index <= current}
              aria-current={index === current ? 'step' : undefined}
            >
              {t(`status.${step}`)}
            </li>
          ))}
        </ol>
      )}
      {isOpen(order.status) && !live ? <p className="muted">{t('notLive')}</p> : null}
      <section aria-labelledby="items-title" className="tf-card tf-stack">
        <h2 id="items-title">{t('items')}</h2>
        <ul className="order-lines">
          {order.items.map((line, index) => (
            <li key={index}>
              <strong>{line.quantity}×</strong> {line.productName}
              {line.modifiers.length === 0 ? null : (
                <div className="muted">{line.modifiers.map((m) => m.name).join(', ')}</div>
              )}
            </li>
          ))}
        </ul>
        {order.guestNote === null ? null : (
          <p>
            <strong>{t('note')}:</strong> {order.guestNote}
          </p>
        )}
        <div className="cart-total">
          <span>{t('total')}</span>
          <span>{displayMoney(order.totalGross, order.currency)}</span>
        </div>
      </section>
      <p className="muted">{tg('payNote')}</p>
      <div>
        <Link className="tf-button tf-button--secondary" href={GUEST_ROUTES.menu}>
          {t('orderMore')}
        </Link>{' '}
        <Link className="tf-button tf-button--ghost" href={GUEST_ROUTES.orders}>
          {t('back')}
        </Link>
      </div>
    </div>
  );
}
