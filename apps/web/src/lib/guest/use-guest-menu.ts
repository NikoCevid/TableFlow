'use client';

import { useCallback, useEffect, useState } from 'react';
import { type GuestMenu, api, call } from '../api.ts';
import { isSessionGone, useGuest } from './guest-context.tsx';

export type MenuState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly menu: GuestMenu }
  | { readonly status: 'error'; readonly error: unknown };

/**
 * The guest menu. Normally served from the browser cache for up to 30 s
 * (the API's Cache-Control); `refresh()` asks the server again (after the
 * server said a price or an item changed).
 */
export function useGuestMenu(): { readonly state: MenuState; readonly refresh: () => void } {
  const { sessionEnded } = useGuest();
  const [state, setState] = useState<MenuState>({ status: 'loading' });
  const [fresh, setFresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    call(api().GET('/api/v1/guest/menu', fresh === 0 ? {} : { cache: 'no-cache' })).then(
      (menu) => {
        if (!cancelled) setState({ status: 'ready', menu });
      },
      (error: unknown) => {
        if (cancelled) return;
        if (isSessionGone(error)) sessionEnded();
        else setState({ status: 'error', error });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [fresh, sessionEnded]);

  const refresh = useCallback(() => {
    setFresh((n) => n + 1);
  }, []);
  return { state, refresh };
}
