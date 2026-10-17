'use client';

import { Alert, Button } from '@tableflow/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import type { GuestSession } from '../../lib/api.ts';
import { itemCount } from '../../lib/guest/cart.ts';
import { useGuest } from '../../lib/guest/guest-context.tsx';
import { useErrorText } from '../error-text.tsx';

export const GUEST_ROUTES = {
  menu: '/menu',
  cart: '/cart',
  orders: '/orders',
  order: (orderId: string) => `/orders/${encodeURIComponent(orderId)}`,
} as const;

/** Header, navigation and the "pay the waiter" note of every guest page. */
export function GuestShell({
  children,
}: {
  readonly children: (session: GuestSession) => ReactNode;
}) {
  const t = useTranslations('guest');
  const errorText = useErrorText();
  const { state, reload, cart } = useGuest();
  const pathname = usePathname();

  if (state.status === 'loading') {
    return (
      <main id="content" className="guest-main">
        <p role="status">{t('landing.opening')}</p>
      </main>
    );
  }
  if (state.status === 'error') {
    return (
      <main id="content" className="guest-main tf-stack">
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
        <div>
          <Button onClick={reload}>{t('landing.retry')}</Button>
        </div>
      </main>
    );
  }
  if (state.status === 'none') return <NoSession expired={state.expired} />;

  const session = state.session;
  const count = itemCount(cart);
  const link = (href: string, label: string) => (
    <Link
      href={href}
      className="guest-nav__link"
      aria-current={pathname === href ? 'page' : undefined}
    >
      {label}
    </Link>
  );

  return (
    <>
      <header className="guest-header">
        <div className="guest-header__venue">
          <strong>{session.venue.name}</strong>
          <span>
            {tableLabel(t('table', { number: session.table.number }), session.table.name)}
          </span>
        </div>
        <nav aria-label={t('nav.label')} className="guest-nav">
          {link(GUEST_ROUTES.menu, t('nav.menu'))}
          {link(GUEST_ROUTES.cart, count === 0 ? t('nav.cart') : t('nav.cartCount', { count }))}
          {link(GUEST_ROUTES.orders, t('nav.orders'))}
        </nav>
      </header>
      <main id="content" className="guest-main">
        {session.orderingEnabled ? null : (
          <Alert tone="warning" className="board-notice">
            {t('paused')}
          </Alert>
        )}
        {children(session)}
      </main>
      <footer className="guest-footer">
        <p>{t('payNote')}</p>
      </footer>
    </>
  );
}

/** "Stol 4", or "Stol 4 · Terasa" when the table has a name of its own. */
export function tableLabel(numberLabel: string, name: string | null): string {
  return name === null || name.trim() === '' || name.trim() === numberLabel
    ? numberLabel
    : `${numberLabel} · ${name}`;
}

export function NoSession({ expired }: { readonly expired: boolean }) {
  const t = useTranslations('guest.noSession');
  return (
    <main id="content" className="guest-main guest-empty tf-stack">
      <h1>{t('title')}</h1>
      <p>{expired ? t('expired') : t('body')}</p>
    </main>
  );
}
