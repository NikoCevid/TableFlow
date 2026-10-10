'use client';

import { REALTIME } from '@tableflow/types';
import { useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { API_ORIGIN, type RealtimeEvent } from './api.ts';
import { FINAL_CODES, type RealtimeEndCode, reconnectDelay } from './realtime.ts';

export type { RealtimeEndCode } from './realtime.ts';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';

interface Handlers {
  readonly onEvent: (event: RealtimeEvent) => void;
  /** Connected (again): the caller catches up on what it missed. */
  readonly onConnected: () => void;
  readonly onEnded: (code: RealtimeEndCode) => void;
}

/**
 * The venue's staff channel. The server decides the rooms from the session
 * cookie and the venue id; the client only listens. Socket.IO reconnects by
 * itself after network trouble; a refused handshake (rate limit) is retried
 * here with backoff, and a final refusal is handed to the page.
 */
export function useStaffSocket(venueId: string, handlers: Handlers): ConnectionState {
  const [state, setState] = useState<ConnectionState>('connecting');
  const latest = useRef(handlers);
  useEffect(() => {
    latest.current = handlers;
  });

  useEffect(() => {
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    const socket: Socket = io(`${API_ORIGIN}${REALTIME.staffNamespace}`, {
      path: REALTIME.path,
      withCredentials: true,
      auth: { venueId },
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
    socket.on(REALTIME.eventName, (event: RealtimeEvent) => {
      latest.current.onEvent(event);
    });

    return () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      socket.removeAllListeners();
      socket.close();
    };
  }, [venueId]);

  return state;
}
