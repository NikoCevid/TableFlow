'use client';

import { ApiError } from '@tableflow/api-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type GuestOrder, api, call } from '../api.ts';
import { type ConnectionState, useGuestSocket } from '../use-realtime-socket.ts';
import { isSessionGone, useGuest } from './guest-context.tsx';

/** Refresh while the socket is down (and as a safety net while it is up). */
export const GUEST_POLL_MS = 15_000;

export type Loadable<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly value: T }
  | { readonly status: 'error'; readonly error: unknown };

/**
 * Something the guest follows live: loaded over REST, loaded again when the
 * server announces a change on the guest's own channel, when the socket
 * reconnects, when the page becomes visible again (phones suspend tabs) and
 * every 15 s. Events carry no data; the REST answer is the truth.
 */
function useLive<T>(
  load: () => Promise<T>,
  wants: (event: { id: string; version: number }) => boolean,
): { readonly state: Loadable<T>; readonly connection: ConnectionState } {
  const { sessionEnded } = useGuest();
  const [state, setState] = useState<Loadable<T>>({ status: 'loading' });
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });

  const refresh = useCallback(() => {
    loadRef.current().then(
      (value) => {
        setState({ status: 'ready', value });
      },
      (error: unknown) => {
        if (isSessionGone(error)) sessionEnded();
        else
          setState((current) =>
            current.status === 'ready' ? current : { status: 'error', error },
          );
      },
    );
  }, [sessionEnded]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, GUEST_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', refresh);
    };
  }, [refresh]);

  const connection = useGuestSocket({
    onEvent: (event) => {
      if (wants(event)) refresh();
    },
    onConnected: refresh,
    onEnded: (code) => {
      if (code === 'SESSION_EXPIRED' || code === 'UNAUTHENTICATED') sessionEnded();
    },
  });

  return { state, connection };
}

export function useGuestOrderList() {
  return useLive<readonly GuestOrder[]>(
    () => call(api().GET('/api/v1/guest/orders')),
    () => true,
  );
}

export function useGuestOrder(orderId: string) {
  const versionRef = useRef(-1);
  const result = useLive<GuestOrder | null>(
    async () => {
      try {
        const order = await call(
          api().GET('/api/v1/guest/orders/{orderId}', { params: { path: { orderId } } }),
        );
        versionRef.current = order.version;
        return order;
      } catch (error) {
        if (error instanceof ApiError && error.code === 'NOT_FOUND') return null;
        throw error;
      }
    },
    (event) => event.id === orderId && event.version > versionRef.current,
  );
  return result;
}
