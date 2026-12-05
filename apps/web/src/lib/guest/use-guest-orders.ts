'use client';

import { ApiError } from '@tableflow/api-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type GuestOrder, api, call } from '../api.ts';
import { type ConnectionState, useGuestSocket } from '../use-realtime-socket.ts';
import { isSessionGone, useGuest } from './guest-context.tsx';
import { isOpen } from './order-status.ts';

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
  wants: (event: { type: string; id: string; version: number }) => boolean,
  options: {
    /** Keep `next` instead of `current`? (An answer that started earlier can arrive later.) */
    readonly newer?: (next: T, current: T) => boolean;
    /** Stop polling (a finished order no longer changes). */
    readonly settled?: (value: T) => boolean;
  } = {},
): { readonly state: Loadable<T>; readonly connection: ConnectionState } {
  const { sessionEnded, verify } = useGuest();
  const [state, setState] = useState<Loadable<T>>({ status: 'loading' });
  const loadRef = useRef(load);
  const optionsRef = useRef(options);
  useEffect(() => {
    loadRef.current = load;
    optionsRef.current = options;
  });
  // Answers are kept in the order the requests were made: a slow, older
  // answer never replaces a newer one.
  const sequence = useRef(0);
  const applied = useRef(0);
  const [settled, setSettled] = useState(false);

  const refresh = useCallback(() => {
    sequence.current += 1;
    const mine = sequence.current;
    loadRef.current().then(
      (value) => {
        if (mine < applied.current) return;
        applied.current = mine;
        setState((current) => {
          const newer = optionsRef.current.newer;
          if (current.status === 'ready' && newer !== undefined && !newer(value, current.value)) {
            return current;
          }
          return { status: 'ready', value };
        });
        setSettled(optionsRef.current.settled?.(value) ?? false);
      },
      (error: unknown) => {
        if (isSessionGone(error)) sessionEnded(error);
        else
          setState((current) =>
            current.status === 'ready' ? current : { status: 'error', error },
          );
      },
    );
  }, [sessionEnded]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (settled) return;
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
  }, [refresh, settled]);

  const connection = useGuestSocket({
    onEvent: (event) => {
      if (wants(event)) refresh();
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

  return { state, connection };
}

export function useGuestOrderList() {
  return useLive<readonly GuestOrder[]>(
    () => call(api().GET('/api/v1/guest/orders')),
    (event) => event.type.startsWith('order.'),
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
    {
      newer: (next, current) =>
        next === null || current === null || next.version >= current.version,
      settled: (order) => order !== null && !isOpen(order.status),
    },
  );
  return result;
}
