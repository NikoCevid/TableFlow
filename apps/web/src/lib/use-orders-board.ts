'use client';

import { ApiError } from '@tableflow/api-client';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  type OrderPage,
  type RealtimeEvent,
  type StaffOrder,
  type TransitionResult,
  type TransitionTarget,
  api,
  call,
  ifMatch,
} from './api.ts';
import { BoardStore } from './board-store.ts';
import { type CancelChoice, cancelTransitionBody } from './cancel-choice.ts';
import { OrdersSync, type SyncSource } from './sync.ts';
import type { RealtimeEndCode } from './use-realtime-socket.ts';
import { type ConnectionState, useStaffSocket } from './use-realtime-socket.ts';

/** Fallback refresh while the board is open (also when the socket looks fine). */
export const POLL_INTERVAL_MS = 15_000;
const BOARD_PAGE = 100;
const FINISHED_LOADED = 20;

function venueSource(venueId: string): SyncSource {
  const params = { path: { venueId } };
  return {
    events: (after) =>
      call(
        api().GET('/api/v1/venues/{venueId}/events', {
          params: { ...params, query: after === null ? {} : { after: String(after) } },
        }),
      ),
    async orders() {
      const all: StaffOrder[] = [];
      // Every page: an order waiting to be accepted must never be left out, and
      // the list holds only what needs attention and what was just accepted.
      let cursor: string | null = null;
      do {
        const result: OrderPage = await call(
          api().GET('/api/v1/venues/{venueId}/orders', {
            params: {
              ...params,
              query: { board: 'true', limit: BOARD_PAGE, ...(cursor === null ? {} : { cursor }) },
            },
          }),
        );
        all.push(...result.items);
        cursor = result.nextCursor;
      } while (cursor !== null);
      const finished = await call(
        api().GET('/api/v1/venues/{venueId}/orders', {
          params: { ...params, query: { status: 'DELIVERED,CANCELLED', limit: FINISHED_LOADED } },
        }),
      );
      return [...all, ...finished.items];
    },
    async order(orderId) {
      try {
        return await call(
          api().GET('/api/v1/venues/{venueId}/orders/{orderId}', {
            params: { path: { venueId, orderId } },
          }),
        );
      } catch (error) {
        if (error instanceof ApiError && error.code === 'NOT_FOUND') return null;
        throw error;
      }
    },
  };
}

/**
 * The kitchen screen (A-205 phase 2d): the same events, but its orders are the
 * kitchen's view (kitchen orders, their kitchen lines only). An order that is
 * not a kitchen order (404) is none of its business.
 */
function kitchenSource(venueId: string): SyncSource {
  const params = { path: { venueId } };
  return {
    events: (after) => venueSource(venueId).events(after),
    async orders() {
      const result = await call(api().GET('/api/v1/venues/{venueId}/kitchen/orders', { params }));
      return result.items;
    },
    async order(orderId) {
      try {
        return await call(
          api().GET('/api/v1/venues/{venueId}/kitchen/orders/{orderId}', {
            params: { path: { venueId, orderId } },
          }),
        );
      } catch (error) {
        if (error instanceof ApiError && error.code === 'NOT_FOUND') return null;
        throw error;
      }
    },
  };
}

/** Which orders a screen follows: the waiters' board, or the kitchen's. */
export type OrdersScreen = 'board' | 'kitchen';

export interface OrdersBoard {
  readonly orders: ReadonlyMap<string, StaffOrder>;
  readonly loaded: boolean;
  readonly loadError: unknown;
  readonly connection: ConnectionState | 'offline';
  readonly lastSync: number | null;
  readonly refresh: () => void;
  /** Moves an order; resolves with the server's answer, never optimistically. */
  readonly transition: (
    order: StaffOrder,
    to: TransitionTarget,
    cancel?: CancelChoice,
  ) => Promise<TransitionResult>;
  readonly acknowledge: (order: StaffOrder) => Promise<TransitionResult>;
}

function subscribeOnline(listener: () => void): () => void {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}

/** Whether the browser believes it has a network (a hint only: the socket is the truth). */
function useOnline(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true,
  );
}

/** Something besides the orders changed: read it again. */
export type VenueChange = 'product' | 'floor_plan' | 'reload';

export function useOrdersBoard(
  venueId: string,
  onEnded: (code: RealtimeEndCode) => void,
  /**
   * A product was marked sold out or put back on offer, a floor plan was
   * published or renamed, or everything was read again (something may have
   * been missed). Live, caught up or polled: as the orders are.
   */
  onVenueChange?: (change: VenueChange) => void,
  screen: OrdersScreen = 'board',
): OrdersBoard {
  // One store per mounted board; the page remounts the board when the venue changes.
  const [store] = useState(() => new BoardStore());
  const board = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  // Created by the effect below, so that a remount (React StrictMode in
  // development, or a fast navigation) always gets a live one.
  const syncRef = useRef<OrdersSync | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [lastSync, setLastSync] = useState<number | null>(null);
  const online = useOnline();
  const venueChange = useRef(onVenueChange);
  useEffect(() => {
    venueChange.current = onVenueChange;
  });

  const run = useCallback(
    (step: () => Promise<void>) => {
      step().then(
        () => {
          setLoadError(null);
          setLastSync(Date.now());
        },
        (error: unknown) => {
          setLoadError(error);
          if (
            error instanceof ApiError &&
            (error.code === 'UNAUTHENTICATED' ||
              error.code === 'SESSION_EXPIRED' ||
              error.code === 'FORBIDDEN' ||
              error.code === 'NOT_FOUND' ||
              error.code === 'MFA_REQUIRED')
          ) {
            onEnded(error.code);
          }
        },
      );
    },
    [onEnded],
  );

  /** Runs a step on the current sync (none between unmount and remount: skipped). */
  const withSync = useCallback(
    (step: (sync: OrdersSync) => Promise<void>) => {
      const sync = syncRef.current;
      if (sync !== null) run(() => step(sync));
    },
    [run],
  );

  useEffect(() => {
    const source = screen === 'kitchen' ? kitchenSource(venueId) : venueSource(venueId);
    const sync = new OrdersSync(source, store, {
      other(event) {
        if (event.type === 'product.availability_changed') venueChange.current?.('product');
        else if (event.type === 'floor_plan.changed') venueChange.current?.('floor_plan');
      },
      reloaded() {
        venueChange.current?.('reload');
      },
    });
    syncRef.current = sync;
    run(() => sync.reload());
    return () => {
      sync.stop();
      if (syncRef.current === sync) syncRef.current = null;
    };
  }, [venueId, store, run, screen]);

  const connection = useStaffSocket(venueId, {
    onEvent: (event: RealtimeEvent) => {
      withSync((sync) => sync.onEvent(event));
    },
    onConnected: () => {
      withSync((sync) => sync.catchUp());
    },
    onEnded,
  });

  // Polling fallback, and catching up when the tablet wakes or the network returns.
  useEffect(() => {
    const timer = setInterval(() => {
      withSync((sync) => sync.catchUp());
    }, POLL_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') withSync((sync) => sync.catchUp());
    };
    const onOnline = () => {
      withSync((sync) => sync.catchUp());
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [withSync]);

  const afterChange = useCallback(
    async (request: Promise<TransitionResult>, order: StaffOrder) => {
      try {
        const result = await request;
        // On the kitchen screen the answer is already the kitchen's view of it.
        store.upsert(result.order);
        return result;
      } catch (error) {
        // Whatever happened, show the order as the server has it now.
        void syncRef.current?.refetch(order.id).catch(() => undefined);
        throw error;
      }
    },
    [store],
  );

  const transition = useCallback<OrdersBoard['transition']>(
    (order, to, cancel) =>
      screen === 'kitchen'
        ? afterChange(
            call(
              api().POST('/api/v1/venues/{venueId}/kitchen/orders/{orderId}/transitions', {
                params: {
                  path: { venueId, orderId: order.id },
                  header: { 'If-Match': ifMatch(order.version) },
                },
                // The kitchen screen offers only its two steps.
                body: { to: to as 'IN_PREPARATION' | 'READY' },
              }),
            ),
            order,
          )
        : afterChange(
            call(
              api().POST('/api/v1/venues/{venueId}/orders/{orderId}/transitions', {
                params: {
                  path: { venueId, orderId: order.id },
                  header: { 'If-Match': ifMatch(order.version) },
                },
                body: cancel === undefined ? { to } : { ...cancelTransitionBody(cancel), to },
              }),
            ),
            order,
          ),
    [venueId, afterChange, screen],
  );

  const acknowledge = useCallback<OrdersBoard['acknowledge']>(
    (order) =>
      afterChange(
        call(
          api().POST('/api/v1/venues/{venueId}/orders/{orderId}/acknowledge', {
            params: {
              path: { venueId, orderId: order.id },
              header: { 'If-Match': ifMatch(order.version) },
            },
          }),
        ),
        order,
      ),
    [venueId, afterChange],
  );

  return {
    orders: board.orders,
    loaded: board.loaded,
    loadError,
    connection: online ? connection : 'offline',
    lastSync,
    refresh: () => {
      withSync((sync) => sync.reload());
    },
    transition,
    acknowledge,
  };
}
