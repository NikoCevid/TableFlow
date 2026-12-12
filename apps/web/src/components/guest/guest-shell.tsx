'use client';

import type { GuestSessionEndReason } from '@tableflow/shared';
import { Alert, Button, Icon } from '@tableflow/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import type { GuestSession } from '../../lib/api.ts';
import { useGuest } from '../../lib/guest/guest-context.tsx';
import { useErrorText } from '../error-text.tsx';
import { LanguageMenu } from '../language-menu.tsx';
import { ThemeMenu } from '../theme-menu.tsx';
import { LegalLinks } from '../legal/legal-links.tsx';
import {
  DockProvider,
  useFrameElements,
  useKeyboardFields,
  useScrollMemory,
  useSteadyDock,
} from './guest-frame.tsx';
import { Opening } from './opening.tsx';
import { GUEST_ROUTES } from './routes.ts';

/**
 * The frame of every guest page (A-191, Figma 06-11). The menu (`home`): the
 * venue's name and the table as a pill. Every other page: back to the menu, the
 * page's name, and a strip under it with the venue and the table. "Moje
 * narudžbe" is always one tap away; the "pay the waiter" note closes the page.
 */
export function GuestShell({
  children,
  home = false,
  title,
  payNote = true,
}: {
  readonly children: (session: GuestSession) => ReactNode;
  readonly home?: boolean;
  /** The page's name in the top bar (not its heading). */
  readonly title?: string;
  /** "Plaćate konobaru…" at the bottom; off where the page's summary says it (once per screen). */
  readonly payNote?: boolean;
}) {
  const t = useTranslations('guest');
  const errorText = useErrorText();
  const { state, reload } = useGuest();
  const pathname = usePathname();
  const { scroller, setScroller, dock, setDock } = useFrameElements();
  useScrollMemory(scroller, pathname);
  useKeyboardFields(scroller);
  useSteadyDock(scroller, dock);

  if (state.status === 'loading') {
    return (
      <main id="content" className="guest-main">
        <Opening onRetry={reload} />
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
  if (state.status === 'none') return <NoSession expired={state.expired} reason={state.reason} />;

  const session = state.session;
  const table = tableLabel(t('table', { number: session.table.number }), session.table.name);
  const orders = (
    <Link
      href={GUEST_ROUTES.orders}
      className="guest-top__link"
      aria-current={pathname === GUEST_ROUTES.orders ? 'page' : undefined}
    >
      <Icon name="list" />
      <span>{t('nav.orders')}</span>
    </Link>
  );

  return (
    // A-223, 1: the page scrolls in its own box and the dock sits under it (guest-frame.tsx).
    <div className="guest">
      <div className="guest-scroll" ref={setScroller} data-guest-scroller="">
        {home ? (
          <header className="guest-top guest-top--home">
            {/* A-223, 1: the name over the table on a phone, in two lines if it must. */}
            <div className="guest-top__place">
              <span className="guest-top__venue" data-testid="guest-venue">
                {session.venue.name}
              </span>
              <span className="guest-top__table">{table}</span>
            </div>
            <nav aria-label={t('nav.label')} className="guest-top__nav">
              {orders}
            </nav>
            <ThemeMenu />
            <LanguageMenu owner="guest" />
          </header>
        ) : (
          <header className="guest-top">
            <div className="guest-top__bar">
              <Link href={GUEST_ROUTES.menu} className="guest-top__back" aria-label={t('nav.menu')}>
                <Icon name="back" />
              </Link>
              <span className="guest-top__title">{title}</span>
              <nav aria-label={t('nav.label')} className="guest-top__nav">
                {orders}
              </nav>
              <ThemeMenu />
              <LanguageMenu owner="guest" />
            </div>
            <div className="guest-strip">
              <span>{t('strip', { venue: session.venue.name })}</span>
              <strong>{table}</strong>
            </div>
          </header>
        )}
        <main id="content" className="guest-main">
          {session.orderingEnabled ? null : (
            <Alert tone="warning" className="board-notice">
              {t('paused')}
            </Alert>
          )}
          <DockProvider value={dock}>{children(session)}</DockProvider>
          {payNote ? <p className="guest-footer">{t('payNote')}</p> : null}
          <LegalLinks />
        </main>
      </div>
      <div className="guest-dock" ref={setDock} />
    </div>
  );
}

/** "Stol 4", or "Stol 4 · Terasa" when the table has a name of its own. */
export function tableLabel(numberLabel: string, name: string | null): string {
  return name === null || name.trim() === '' || name.trim() === numberLabel
    ? numberLabel
    : `${numberLabel} · ${name}`;
}

export function NoSession({
  expired,
  reason,
}: {
  readonly expired: boolean;
  /** Why the server ended it, when it said (A-212 D). */
  readonly reason?: GuestSessionEndReason | undefined;
}) {
  const t = useTranslations('guest.noSession');
  return (
    <main id="content" className="guest-main guest-empty tf-stack">
      <div className="corner-menus">
        <ThemeMenu />
        <LanguageMenu owner="guest" />
      </div>
      <span className="guest-empty__icon" aria-hidden="true">
        <Icon name="qr" size={28} />
      </span>
      <h1 className="tf-display">{t('title')}</h1>
      <p className="muted" data-reason={reason}>
        {reason !== undefined ? t(reason) : expired ? t('expired') : t('body')}
      </p>
      <LegalLinks />
    </main>
  );
}
