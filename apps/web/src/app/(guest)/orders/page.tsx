'use client';

import { Alert, Badge } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useErrorText } from '../../../components/error-text.tsx';
import { GuestShell } from '../../../components/guest/guest-shell.tsx';
import { GUEST_ROUTES } from '../../../components/guest/routes.ts';
import { useFormat } from '../../../lib/use-format.ts';
import { guestStatus, isOpen } from '../../../lib/guest/order-status.ts';
import { useGuestOrderList } from '../../../lib/guest/use-guest-orders.ts';

export default function GuestOrdersPage() {
  const t = useTranslations('guest.orders');
  return <GuestShell title={t('title')}>{() => <OrderList />}</GuestShell>;
}

function OrderList() {
  const { displayMoney } = useFormat();
  const t = useTranslations('guest.orders');
  const errorText = useErrorText();
  const { state } = useGuestOrderList();
  return (
    <div className="tf-stack">
      <h1 className="tf-display guest-page-title">{t('title')}</h1>
      {state.status === 'loading' ? <p role="status">{t('loadingList')}</p> : null}
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {state.status === 'ready' && state.value.length === 0 ? <p>{t('empty')}</p> : null}
      {state.status === 'ready' && state.value.length > 0 ? (
        <ul className="guest-orders">
          {state.value.map((order) => (
            <li
              key={order.id}
              className="tf-card"
              data-testid="guest-order"
              data-status={order.status}
            >
              <Link href={GUEST_ROUTES.order(order.id)}>
                <span>
                  <strong>{t('order', { number: order.number })}</strong>
                  <br />
                  <span className="muted">{displayMoney(order.totalGross, order.currency)}</span>
                </span>
                <Badge
                  tone={
                    guestStatus(order.status) === 'PENDING'
                      ? 'warning'
                      : isOpen(order.status)
                        ? 'accent'
                        : guestStatus(order.status) === 'DELIVERED'
                          ? 'info'
                          : 'neutral'
                  }
                  dot
                >
                  {t(`status.${guestStatus(order.status)}`)}
                </Badge>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
