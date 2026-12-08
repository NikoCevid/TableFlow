'use client';

import { ApiError } from '@tableflow/api-client';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  type OrderPage,
  type RealtimeEvent,
  type StaffOrder,
  type TableFinish,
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
/** Before the venue's business day is known: the latest finished orders only. */
const FINISHED_LOADED = 20;
/** "Završeno" holds today's finished orders, read in pages of 100, at most this many pages. */
const FINISHED_PAGES = 5;

function venueSource(venueId: string, today: () => string | null): SyncSource {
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
      // "Završeno": today's (A-212 C), as many as a busy day has.
      const day = today();
      let finishedCursor: string | null = null;
      for (let page = 0; page < FINISHED_PAGES; page += 1) {
        const result: OrderPage = await call(
          api().GET('/api/v1/venues/{venueId}/orders', {
            params: {
              ...params,
              query: {
                status: 'DELIVERED,CANCELLED',
                ...(day === null
                  ? { limit: FINISHED_LOADED }
                  : { businessDate: day, limit: BOARD_PAGE }),
                ...(finishedCursor === null ? {} : { cursor: finishedCursor }),
              },
            },
          }),
        );
        all.push(...result.items);
        finishedCursor = result.nextCursor;
        if (day === null || finishedCursor === null) break;
      }
      return all;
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
  /**
   * "Dovršeno" for a table (A-212 C): delivers the accepted orders the waiter
   * saw (`orderIds`, A-214 3). The same `key` again (a retry after a lost
   * answer) does it once. `keepalive`: sent while the page is closing.
   */
  readonly finishTable: (
    tableId: string,
    key: string,
    body: { readonly orderIds: readonly string[]; readonly heldMs: number },
    options?: { readonly keepalive?: boolean },
  ) => Promise<TableFinish>;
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
export type VenueChange = 'product' | 'floor_plan' | 'table' | 'venue' | 'reload';

export function useOrdersBoard(
  venueId: string,
  onEnded: (code: RealtimeEndCode) => void,
  /**
   * A product was marked sold out or put back on offer, a floor plan was
   * published or renamed, or everything was read again (something may have
   * been missed). Live, caught up or polled: as the orders are.
   */
  onVenueChange?: (change: VenueChange) => void,
  /** The venue's business date ("Završeno" is that day's); null until the venue is read. */
  today: string | null = null,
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
  const todayRef = useRef(today);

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
    const sync = new OrdersSync(
      venueSource(venueId, () => todayRef.current),
      store,
      {
        other(event) {
          // Sold out, or a price or product changed (A-214, 5): the offer reads the menu again.
          if (event.type === 'product.availability_changed' || event.type === 'menu.changed')
            venueChange.current?.('product');
          else if (event.type === 'floor_plan.changed') venueChange.current?.('floor_plan');
          else if (event.type === 'table.changed') venueChange.current?.('table');
          // Ordering stopped or resumed for the whole venue (A-213), on any device.
          else if (event.type === 'venue.ordering_changed') venueChange.current?.('venue');
        },
        reloaded() {
          venueChange.current?.('reload');
        },
      },
    );
    syncRef.current = sync;
    run(() => sync.reload());
    return () => {
      sync.stop();
      if (syncRef.current === sync) syncRef.current = null;
    };
  }, [venueId, store, run]);

  // The business day is known (the venue was read), or a new one began: read
  // "Završeno" for it.
  useEffect(() => {
    if (todayRef.current === today) return;
    todayRef.current = today;
    if (today !== null) withSync((sync) => sync.reload());
  }, [today, withSync]);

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
      afterChange(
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
    [venueId, afterChange],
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

  const finishTable = useCallback<OrdersBoard['finishTable']>(
    async (tableId, key, body, options = {}) => {
      try {
        const result = await call(
          api().POST('/api/v1/venues/{venueId}/tables/{tableId}/finish', {
            params: { path: { venueId, tableId }, header: { 'Idempotency-Key': key } },
            body: { orderIds: [...body.orderIds], heldMs: body.heldMs },
            ...(options.keepalive === true ? { keepalive: true } : {}),
          }),
        );
        for (const order of result.delivered) store.upsert(order);
        return result;
      } catch (error) {
        // Whatever happened, show the orders as the server has them now.
        const sync = syncRef.current;
        if (sync !== null) void sync.reload().catch(() => undefined);
        throw error;
      }
    },
    [venueId, store],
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
    finishTable,
  };
}
