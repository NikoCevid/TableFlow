'use client';

import { REALTIME } from '@tableflow/types';
import { useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { API_ORIGIN, type RealtimeEvent } from './api.ts';
import { FINAL_CODES, type RealtimeEndCode, reconnectDelay } from './realtime.ts';

export type { RealtimeEndCode } from './realtime.ts';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';

/** Staff events carry `seq`; guest events do not. */
export type SocketEvent = Omit<RealtimeEvent, 'seq'> & { readonly seq?: number };

interface Handlers<E> {
  readonly onEvent: (event: E) => void;
  /** Connected (again): the caller catches up on what it missed. */
  readonly onConnected: () => void;
  readonly onEnded: (code: RealtimeEndCode) => void;
}

/** The venue's staff channel (`/staff`, events with `seq`). */
export function useStaffSocket(
  venueId: string,
  handlers: Handlers<RealtimeEvent>,
): ConnectionState {
  return useRealtimeSocket(REALTIME.staffNamespace, venueId, handlers);
}

/** The guest's own channel (`/guest`): only this session's orders, no `seq`. */
export function useGuestSocket(handlers: Handlers<SocketEvent>): ConnectionState {
  return useRealtimeSocket(REALTIME.guestNamespace, null, handlers);
}

/**
 * A realtime channel. The server decides the rooms from the cookie (and, for
 * staff, the venue id); the client only listens. Socket.IO reconnects by
 * itself after network trouble; a refused handshake (rate limit) is retried
 * here with backoff, and a final refusal is handed to the page.
 */
function useRealtimeSocket<E>(
  namespace: string,
  venueId: string | null,
  handlers: Handlers<E>,
): ConnectionState {
  const [state, setState] = useState<ConnectionState>('connecting');
  const latest = useRef(handlers);
  useEffect(() => {
    latest.current = handlers;
  });

  useEffect(() => {
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const socket: Socket = io(`${API_ORIGIN}${namespace}`, {
      path: REALTIME.path,
      withCredentials: true,
      ...(venueId === null ? {} : { auth: { venueId } }),
      transports: ['websocket', 'polling'],
      reconnectionDelayMax: 10_000,
    });

    const end = (code: string) => {
      closed = true;
      setState('disconnected');
      socket.close();
      latest.current.onEnded(code as RealtimeEndCode);
    };

    socket.on('connect', () => {
      attempt = 0;
      setState('connected');
      latest.current.onConnected();
    });
    socket.on('disconnect', () => {
      if (!closed) setState('disconnected');
    });
    socket.on('connect_error', (error: Error & { data?: { code?: unknown } }) => {
      if (closed) return;
      setState('disconnected');
      const code = typeof error.data?.code === 'string' ? error.data.code : null;
      if (code !== null && FINAL_CODES.has(code)) {
        end(code);
        return;
      }
      // A refusal by the server's middleware is not retried by Socket.IO itself.
      if (!socket.active) {
        attempt += 1;
        timer = setTimeout(() => {
          if (!closed) socket.connect();
        }, reconnectDelay(attempt));
      }
    });
    socket.on(REALTIME.endedEventName, (payload: { code?: unknown }) => {
      end(typeof payload.code === 'string' ? payload.code : 'UNAUTHENTICATED');
    });
    socket.on(REALTIME.eventName, (event: E) => {
      latest.current.onEvent(event);
    });

    return () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      socket.removeAllListeners();
      socket.close();
    };
  }, [namespace, venueId]);

  return state;
}
