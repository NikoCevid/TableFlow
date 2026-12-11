'use client';

import { Alert, Button } from '@tableflow/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type ReactNode, useState } from 'react';
import type { Me } from '../lib/api.ts';
import { homeFor, showsVenuesLink } from '../lib/navigation.ts';
import { type StaffSession, signOut, useStaffSession } from '../lib/use-staff-session.ts';
import { useErrorText } from './error-text.tsx';
import { LanguageMenu } from './language-menu.tsx';
import { ThemeMenu } from './theme-menu.tsx';

/** Header and main region of every signed-in staff page. */
export function StaffShell({
  title,
  titleFor,
  status,
  children,
  showVenuesLink = true,
  chrome = true,
}: {
  readonly title: string;
  /** The title once the user is known (e.g. with the venue's name); `title` until then. */
  readonly titleFor?: (me: Me) => string;
  readonly status?: ReactNode;
  readonly children: (me: Me) => ReactNode;
  readonly showVenuesLink?: boolean;
  /**
   * false: no header and no main of its own; the page draws its own frame
   * (the board's AppShell) once the user is known.
   */
  readonly chrome?: boolean;
}) {
  const session = useStaffSession();
  const t = useTranslations();
  const router = useRouter();
  const [leaving, setLeaving] = useState(false);
  const [logoutError, setLogoutError] = useState<unknown>(null);
  const errorText = useErrorText();

  if (!chrome) {
    return session.status === 'ready' ? (
      <>{children(session.me)}</>
    ) : (
      <main id="content" className="shell-main">
        <SessionBody session={session}>{children}</SessionBody>
      </main>
    );
  }

  return (
    <>
      <header className="shell-header">
        <h1>
          {titleFor !== undefined && session.status === 'ready' ? titleFor(session.me) : title}
        </h1>
        {status}
        {/* A-214, 2: "Lokali" only for someone with a choice to make (showsVenuesLink). */}
        {showVenuesLink && session.status === 'ready' && showsVenuesLink(session.me) ? (
          <Link className="tf-button tf-button--ghost" href={homeFor(session.me)}>
            {t('nav.venues')}
          </Link>
        ) : null}
        <ThemeMenu />
        <LanguageMenu owner={session.status === 'ready' ? 'account' : 'signed-out'} />
        <Button
          variant="secondary"
          busy={leaving}
          onClick={() => {
            setLeaving(true);
            setLogoutError(null);
            signOut((path) => {
              router.replace(path);
            }).catch((error: unknown) => {
              setLogoutError(error);
              setLeaving(false);
            });
          }}
        >
          {t('nav.logout')}
        </Button>
      </header>
      <main id="content" className="shell-main">
        {logoutError === null ? null : (
          <Alert tone="danger" live="alert" className="board-notice">
            {t('nav.logoutFailed')} {errorText(logoutError)}
          </Alert>
        )}
        <SessionBody session={session}>{children}</SessionBody>
      </main>
    </>
  );
}

/** "Odjava": signs out and goes to the sign-in page; a failure stays beside it until the next try. */
export function SignOutButton() {
  const t = useTranslations();
  const router = useRouter();
  const errorText = useErrorText();
  const [leaving, setLeaving] = useState(false);
  const [logoutError, setLogoutError] = useState<unknown>(null);
  return (
    <>
      <Button
        variant="secondary"
        busy={leaving}
        onClick={() => {
          setLeaving(true);
          setLogoutError(null);
          signOut((path) => {
            router.replace(path);
          }).catch((error: unknown) => {
            setLogoutError(error);
            setLeaving(false);
          });
        }}
      >
        {t('nav.logout')}
      </Button>
      {logoutError === null ? null : (
        <Alert tone="danger" live="alert" className="staff-account__error">
          {t('nav.logoutFailed')} {errorText(logoutError)}
        </Alert>
      )}
    </>
  );
}

/**
 * The signed-in person in a top bar: initials and name, the venues, sign out
 * (an error stays beside it until the next try).
 */
export function StaffAccount({ me }: { readonly me: Me }) {
  const t = useTranslations();
  const initials = me.user.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toLocaleUpperCase('hr') ?? '')
    .join('');
  return (
    <div className="staff-account">
      <span className="staff-account__avatar" aria-hidden="true">
        {initials}
      </span>
      <span className="staff-account__name">{me.user.name}</span>
      <ThemeMenu />
      <LanguageMenu owner="account" />
      {showsVenuesLink(me) ? (
        <Link className="tf-button tf-button--ghost" href={homeFor(me)}>
          {t('nav.venues')}
        </Link>
      ) : null}
      <SignOutButton />
    </div>
  );
}

function SessionBody({
  session,
  children,
}: {
  session: StaffSession;
  children: (me: Me) => ReactNode;
}) {
  const t = useTranslations();
  const errorText = useErrorText();
  switch (session.status) {
    case 'loading':
      return <p role="status">{t('app.loading')}</p>;
    case 'error':
      return (
        <div className="tf-stack">
          <Alert tone="danger" live="alert">
            {errorText(session.error)}
          </Alert>
          <div>
            <Button onClick={session.retry}>{t('board.refresh')}</Button>
          </div>
        </div>
      );
    case 'ready':
      return <>{children(session.me)}</>;
  }
}
