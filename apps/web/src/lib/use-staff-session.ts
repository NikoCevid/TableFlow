'use client';

import { ApiError } from '@tableflow/api-client';
import { usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { type Me, api, call } from './api.ts';
import { ROUTES, routeForStep, stepFor, withNext } from './navigation.ts';

export type StaffSession =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly me: Me }
  | { readonly status: 'error'; readonly error: unknown; readonly retry: () => void };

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
  const retry = useCallback(() => {
    setState({ status: 'loading' });
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    call(api().GET('/api/v1/auth/me')).then(
      (me) => {
        if (cancelled) return;
        const step = stepFor(me);
        if (step !== 'ready') {
          router.replace(routeForStep(step, pathname));
          return;
        }
        setState({ status: 'ready', me });
      },
      (error: unknown) => {
        if (cancelled) return;
        if (
          error instanceof ApiError &&
          (error.code === 'UNAUTHENTICATED' || error.code === 'SESSION_EXPIRED')
        ) {
          router.replace(withNext(ROUTES.login, pathname));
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

/** Signs out and goes to the sign-in page, whatever the server answers. */
export async function signOut(navigate: (path: string) => void): Promise<void> {
  try {
    await call(api().POST('/api/v1/auth/logout'));
  } catch {
    // Already signed out, or offline: the cookie is the server's to forget.
  }
  navigate(ROUTES.login);
}
