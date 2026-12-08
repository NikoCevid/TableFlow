'use client';

import { useEffect, useRef } from 'react';
import { POLL_INTERVAL_MS } from './use-orders-board.ts';
import {
  type ConnectionState,
  type RealtimeEndCode,
  useStaffSocket,
} from './use-realtime-socket.ts';

/** Events in one burst (a table's "Prihvati", a "Dovršeno") are read once. */
export const LIVE_SETTLE_MS = 400;

/**
 * The owner's pages kept live (A-214, 4), by the board's own mechanism: the
 * venue's staff socket hears the outbox's minimal events (`{type, id,
 * version, seq}`, never data), and the page reads its figures again over REST;
 * a burst of events is one read. The socket's (re)connection reads again (what
 * was missed while it was down), and so does a timer every 15 s while the
 * socket is down, and the page coming back to the front: the polling
 * fallback. Nothing is changed from here: the owner only looks.
 *
 * `onChange` is called with no arguments; the page knows what to read.
 * `filter` keeps out events that do not concern the page (default: all).
 */
export function useVenueLive(
  venueId: string,
  onChange: () => void,
  options: {
    readonly filter?: (type: string) => boolean;
    readonly onEnded?: (code: RealtimeEndCode) => void;
  } = {},
): ConnectionState {
  const latest = useRef({ onChange, ...options });
  useEffect(() => {
    latest.current = { onChange, ...options };
  });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const schedule = () => {
    if (timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      latest.current.onChange();
    }, LIVE_SETTLE_MS);
  };
  useEffect(
    () => () => {
      clearTimeout(timer.current);
    },
    [],
  );

  const connection = useStaffSocket(venueId, {
    onEvent: (event) => {
      if (latest.current.filter?.(event.type) ?? true) schedule();
    },
    // Connected again: whatever happened meanwhile is read.
    onConnected: schedule,
    onEnded: (code) => {
      latest.current.onEnded?.(code);
    },
  });

  // The fallback: while the socket is down, read on a timer; and whenever the
  // tablet or the browser tab comes back to the front.
  useEffect(() => {
    const poll =
      connection === 'connected'
        ? undefined
        : setInterval(() => {
            latest.current.onChange();
          }, POLL_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') schedule();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(poll);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // `schedule` only reads refs.
  }, [connection]);

  return connection;
}

/** Order and table events: what the overview's and the lists' figures are made of. */
export function isOrderOrTableEvent(type: string): boolean {
  return (
    type.startsWith('order.') || type.startsWith('table.') || type === 'venue.ordering_changed'
  );
}
