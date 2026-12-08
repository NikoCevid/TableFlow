'use client';

import { useCallback, useEffect, useState } from 'react';
import { type GuestMenu, api, call } from '../api.ts';
import { useGuestSocket } from '../use-realtime-socket.ts';
import { isSessionGone, useGuest } from './guest-context.tsx';

/** While the socket is down the menu is read on a timer instead (the same as orders). */
const MENU_POLL_MS = 15_000;

export type MenuState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly menu: GuestMenu }
  | { readonly status: 'error'; readonly error: unknown };

/**
 * The guest menu, kept live: a product marked sold out or back on offer shows at
 * once. The browser always asks the server (the API's Cache-Control: no-cache,
 * answered by a 304 while nothing changed). `refresh()` asks again, also after
 * the server said a price or an item changed.
 */
export function useGuestMenu(): { readonly state: MenuState; readonly refresh: () => void } {
  const { sessionEnded, verify } = useGuest();
  const [state, setState] = useState<MenuState>({ status: 'loading' });
  const [fresh, setFresh] = useState(0);

  useEffect(() => {
    let cancelled = false;
    call(api().GET('/api/v1/guest/menu')).then(
      (menu) => {
        if (!cancelled) setState({ status: 'ready', menu });
      },
      (error: unknown) => {
        if (cancelled) return;
        if (isSessionGone(error)) sessionEnded(error);
        // A failed refresh keeps the menu on screen; the server checks every order.
        else
          setState((current) =>
            current.status === 'ready' ? current : { status: 'error', error },
          );
      },
    );
    return () => {
      cancelled = true;
    };
  }, [fresh, sessionEnded]);

  const refresh = useCallback(() => {
    setFresh((n) => n + 1);
  }, []);

  const connection = useGuestSocket({
    onEvent: (event) => {
      // Sold out, or a price changed (A-214, 5): the event says only that; the menu is read again.
      if (event.type === 'product.availability_changed' || event.type === 'menu.changed') refresh();
      // The venue stopped or resumed QR ordering (A-213): the session says which.
      if (event.type === 'venue.ordering_changed') {
        verify().catch(() => {
          sessionEnded();
        });
      }
    },
    onConnected: refresh,
    onEnded: (code) => {
      // The socket does not say why; the session check does (A-212 D).
      if (code === 'SESSION_EXPIRED' || code === 'UNAUTHENTICATED') {
        verify().catch(() => {
          sessionEnded();
        });
      }
    },
  });

  useEffect(() => {
    if (connection === 'connected') return;
    const timer = setInterval(refresh, MENU_POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [connection, refresh]);

  return { state, refresh };
}
