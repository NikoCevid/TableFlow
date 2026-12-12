'use client';

import { ApiError } from '@tableflow/api-client';
import { usePathname, useRouter } from 'next/navigation';
import { useLocale } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type Me, api, call } from './api.ts';
import { ROUTES, routeForStep, stepFor, withNext } from './navigation.ts';
import { createSignOutTracker } from './sign-out-state.ts';
import { localeSync } from './staff-locale.ts';

export type StaffSession =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly me: Me }
  | { readonly status: 'error'; readonly error: unknown; readonly retry: () => void };

/**
 * The user asked to sign out (A-224 B): from then on every page that finds its
 * session gone goes to the plain sign-in page, whatever was still on its way
 * (a session read React makes twice in development, a landing redirect, the
 * board's socket). Ended only by a read that started after the sign-out and
 * found a session again.
 */
const signOutState = createSignOutTracker();

/**
 * Where a page goes when the server says its session is gone: back to `here`
 * after signing in, unless the user signed out on purpose, when it is the
 * plain sign-in page.
 */
export function signInAgain(here: string | null): string {
  return signOutState.signedOut() ? ROUTES.login : withNext(ROUTES.login, here);
}

/**
 * The signed-in staff user, for pages that need one. Sends the browser to
 * sign in, or to finish the second factor, when that is what the server says.
 * The server checks every request anyway; this only picks the right page.
 */
export function useStaffSession(): StaffSession {
  const router = useRouter();
  const pathname = usePathname();
  const [state, setState] = useState<StaffSession>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const locale = useLocale();
  const shownLocale = useRef(locale);
  useEffect(() => {
    shownLocale.current = locale;
  }, [locale]);
  const retry = useCallback(() => {
    setState({ status: 'loading' });
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const syncLocale = localeSync();
    const ticket = signOutState.readStarted();
    call(api().GET('/api/v1/auth/me')).then(
      (me) => {
        signOutState.sessionFound(ticket);
        if (cancelled) return;
        const step = stepFor(me);
        if (step !== 'ready') {
          router.replace(routeForStep(step, pathname));
          return;
        }
        setState({ status: 'ready', me });
        // A-216: the person's own language, whatever this device showed before.
        void syncLocale(me).then((own) => {
          if (!cancelled && own !== null && own !== shownLocale.current) router.refresh();
        });
      },
      (error: unknown) => {
        if (cancelled) return;
        if (
          error instanceof ApiError &&
          (error.code === 'UNAUTHENTICATED' || error.code === 'SESSION_EXPIRED')
        ) {
          router.replace(signInAgain(pathname));
          return;
        }
        setState({ status: 'error', error, retry });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [router, pathname, attempt, retry]);

  return state;
}

/**
 * Signs out. Leaves the page only when the server confirms (or says the
 * session is already gone): on a shared tablet, "signed out" must mean that
 * the session is dead, not that the page changed. Otherwise throws, and the
 * page says that signing out did not happen.
 */
export async function signOut(navigate: (path: string) => void): Promise<void> {
  signOutState.begin();
  try {
    await call(api().POST('/api/v1/auth/logout'));
  } catch (error) {
    const gone =
      error instanceof ApiError &&
      (error.code === 'UNAUTHENTICATED' || error.code === 'SESSION_EXPIRED');
    if (!gone) {
      signOutState.abort();
      throw error;
    }
  }
  signOutState.finish();
  navigate(ROUTES.login);
}
