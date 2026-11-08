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

/** One page's interest in a channel. */
interface Listener {
  readonly onState: (state: ConnectionState) => void;
  readonly onEvent: (event: never) => void;
  readonly onConnected: () => void;
  readonly onEnded: (code: RealtimeEndCode) => void;
}

/**
 * A realtime channel. The server decides the rooms from the cookie (and, for
 * staff, the venue id); the client only listens. Socket.IO reconnects by
 * itself after network trouble; a refused handshake (rate limit) is retried
 * here with backoff, and a final refusal is handed to the page.
 */
class Channel {
  readonly listeners = new Set<Listener>();
  state: ConnectionState = 'connecting';
  closed = false;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly socket: Socket;

  constructor(namespace: string, venueId: string | null) {
    this.socket = io(`${API_ORIGIN}${namespace}`, {
      path: REALTIME.path,
      withCredentials: true,
      ...(venueId === null ? {} : { auth: { venueId } }),
      transports: ['websocket', 'polling'],
      reconnectionDelayMax: 10_000,
    });
    this.socket.on('connect', () => {
      this.attempt = 0;
      this.setState('connected');
      for (const listener of [...this.listeners]) listener.onConnected();
    });
    this.socket.on('disconnect', () => {
      if (!this.closed) this.setState('disconnected');
    });
    this.socket.on('connect_error', (error: Error & { data?: { code?: unknown } }) => {
      if (this.closed) return;
      this.setState('disconnected');
      const code = typeof error.data?.code === 'string' ? error.data.code : null;
      if (code !== null && FINAL_CODES.has(code)) {
        this.end(code);
        return;
      }
      // A refusal by the server's middleware is not retried by Socket.IO itself.
      if (!this.socket.active) {
        this.attempt += 1;
        this.timer = setTimeout(() => {
          if (!this.closed) this.socket.connect();
        }, reconnectDelay(this.attempt));
      }
    });
    this.socket.on(REALTIME.endedEventName, (payload: { code?: unknown }) => {
      this.end(typeof payload.code === 'string' ? payload.code : 'UNAUTHENTICATED');
    });
    this.socket.on(REALTIME.eventName, (event: unknown) => {
      for (const listener of [...this.listeners]) listener.onEvent(event as never);
    });
  }

  private setState(state: ConnectionState): void {
    this.state = state;
    for (const listener of [...this.listeners]) listener.onState(state);
  }

  private end(code: string): void {
    this.setState('disconnected');
    this.close();
    for (const listener of [...this.listeners]) listener.onEnded(code as RealtimeEndCode);
  }

  close(): void {
    this.closed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.socket.removeAllListeners();
    this.socket.close();
  }
}

/**
 * The guest's one connection in this browser tab (A-184). A guest moves between
 * menu, basket and orders all the time; each page would otherwise open its own
 * socket, and every one counts against the café's shared per-address limit. It
 * stays for a moment after the last page lets go, which is what a navigation is.
 */
const GUEST_LINGER_MS = 5000;
let guestChannel: Channel | null = null;
let guestLinger: ReturnType<typeof setTimeout> | undefined;

function acquireGuest(): Channel {
  clearTimeout(guestLinger);
  if (guestChannel === null || guestChannel.closed) {
    guestChannel = new Channel(REALTIME.guestNamespace, null);
  }
  return guestChannel;
}

function releaseGuest(channel: Channel): void {
  if (channel.listeners.size > 0 || channel !== guestChannel) return;
  clearTimeout(guestLinger);
  guestLinger = setTimeout(() => {
    if (channel.listeners.size === 0) {
      channel.close();
      if (guestChannel === channel) guestChannel = null;
    }
  }, GUEST_LINGER_MS);
}

/**
 * This browser now sits at another table: the rooms of the open socket are the old
 * table's, and they are chosen at the handshake. Pages connect again from the cookie.
 */
export function reconnectGuestSocket(): void {
  const channel = guestChannel;
  if (channel === null) return;
  guestChannel = null;
  channel.close();
  const next = acquireGuest();
  for (const listener of channel.listeners) {
    listener.onState(next.state);
    next.listeners.add(listener);
  }
}

/** The venue's staff channel (`/staff`, events with `seq`). */
export function useStaffSocket(
  venueId: string,
  handlers: Handlers<RealtimeEvent>,
): ConnectionState {
  return useRealtimeSocket(REALTIME.staffNamespace, venueId, handlers);
}

/** The guest's own channel (`/guest`): this session's orders and the venue's menu, no `seq`. */
export function useGuestSocket(handlers: Handlers<SocketEvent>): ConnectionState {
  return useRealtimeSocket(REALTIME.guestNamespace, null, handlers);
}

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
    const guest = venueId === null;
    const channel = guest ? acquireGuest() : new Channel(namespace, venueId);
    const listener: Listener = {
      onState: setState,
      onEvent: (event: never) => {
        latest.current.onEvent(event);
      },
      onConnected: () => {
        latest.current.onConnected();
      },
      onEnded: (code) => {
        latest.current.onEnded(code);
      },
    };
    channel.listeners.add(listener);
    // A shared channel may be connected already; say so once this effect is done.
    queueMicrotask(() => {
      if (channel.listeners.has(listener)) listener.onState(channel.state);
    });

    return () => {
      // After a table change the listener lives on the new channel.
      const current = guest ? (guestChannel ?? channel) : channel;
      current.listeners.delete(listener);
      channel.listeners.delete(listener);
      if (guest) releaseGuest(current);
      else channel.close();
    };
  }, [namespace, venueId]);

  return state;
}
