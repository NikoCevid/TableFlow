'use client';

import { ApiError } from '@tableflow/api-client';
import type { GuestSessionEndReason } from '@tableflow/shared';
import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import { type GuestSession, api, call } from '../api.ts';
import { reconnectGuestSocket } from '../use-realtime-socket.ts';
import { type Cart, type CartAction, cartReducer, parseStoredCart } from './cart.ts';
import { sessionEndReason } from './session-end.ts';
import { sameLocation } from './location.ts';

export type GuestSessionState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly session: GuestSession }
  /**
   * No session (never scanned), or it ended (time, rotated code, table off).
   * `reason`: why, when the server said (A-212 D).
   */
  | {
      readonly status: 'none';
      readonly expired: boolean;
      readonly reason?: GuestSessionEndReason;
    }
  | { readonly status: 'error'; readonly error: unknown };

interface GuestContextValue {
  readonly state: GuestSessionState;
  readonly reload: () => void;
  /**
   * Asks the server for the session now (another tab may have moved this
   * browser to another table, a manager may have paused ordering). Updates
   * the state when anything changed; resolves with the current session, or
   * null when there is none any more.
   */
  readonly verify: () => Promise<GuestSession | null>;
  /**
   * The server said the session is gone (401 on any call). Pass its error so
   * the guest is told why; the first reason heard is kept.
   */
  readonly sessionEnded: (error?: unknown) => void;
  readonly cart: Cart;
  readonly dispatch: (action: CartAction) => void;
}

const GuestContext = createContext<GuestContextValue | null>(null);

export function useGuest(): GuestContextValue {
  const value = useContext(GuestContext);
  if (value === null) throw new Error('useGuest outside GuestProvider');
  return value;
}

const HAD_SESSION_KEY = 'tf-guest-had-session';

/**
 * Whether this tab had a guest session before. The API clears the cookie on
 * the first answer that says the session ended; other requests in flight then
 * see no session at all. For the guest it is the same story: it ended.
 */
function rememberSession(had: boolean): void {
  try {
    if (had) window.sessionStorage.setItem(HAD_SESSION_KEY, '1');
  } catch {
    // Storage unavailable: the message is a little less precise, nothing more.
  }
}

function hadSession(): boolean {
  try {
    return window.sessionStorage.getItem(HAD_SESSION_KEY) === '1';
  } catch {
    return false;
  }
}

/** The same session as far as the page is concerned (table, lifetime, ordering). */
export function sameSession(a: GuestSession, b: GuestSession): boolean {
  return (
    a.table.number === b.table.number &&
    a.table.name === b.table.name &&
    a.venue.name === b.venue.name &&
    a.expiresAt === b.expiresAt &&
    a.orderingEnabled === b.orderingEnabled
  );
}

/**
 * Nothing the guest sees changed: the same session, and the same location
 * check (A-213 B15: a pass from staff must show when the session is read
 * again, though the guest is still at the same table).
 */
export function sameView(a: GuestSession, b: GuestSession): boolean {
  return sameSession(a, b) && sameLocation(a.location, b.location);
}

/** The session ended: keep a reason already known (answers race each other). */
function ended(
  current: GuestSessionState,
  reason: GuestSessionEndReason | undefined,
): GuestSessionState {
  if (current.status === 'none' && current.reason !== undefined) return current;
  return reason === undefined
    ? { status: 'none', expired: true }
    : { status: 'none', expired: true, reason };
}

export function isSessionGone(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === 'UNAUTHENTICATED' || error.code === 'SESSION_EXPIRED')
  );
}

/** The guest's session and basket, for every guest page. */
export function GuestProvider({ children }: { readonly children: ReactNode }) {
  const [state, setState] = useState<GuestSessionState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => {
    setState({ status: 'loading' });
    setAttempt((n) => n + 1);
  }, []);
  const sessionEnded = useCallback((error?: unknown) => {
    setState((current) => ended(current, sessionEndReason(error)));
  }, []);

  const verify = useCallback(async (): Promise<GuestSession | null> => {
    try {
      const session = await call(api().GET('/api/v1/guest/session'));
      setState((current) =>
        current.status === 'ready' && sameView(current.session, session)
          ? current
          : { status: 'ready', session },
      );
      return session;
    } catch (error) {
      if (isSessionGone(error)) {
        setState((current) => ended(current, sessionEndReason(error)));
        return null;
      }
      throw error;
    }
  }, []);

  // A tab that comes back to the front checks where it is.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') verify().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [verify]);

  useEffect(() => {
    let cancelled = false;
    call(api().GET('/api/v1/guest/session')).then(
      (session) => {
        // The server confirmed a session in this tab, even if this effect was
        // superseded (a remount): a later "gone" is then an ended session.
        rememberSession(true);
        if (cancelled) return;
        setState({ status: 'ready', session });
      },
      (error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.code === 'SESSION_EXPIRED') {
          setState((current) => ended(current, sessionEndReason(error)));
        } else if (error instanceof ApiError && error.code === 'UNAUTHENTICATED') {
          setState({ status: 'none', expired: hadSession() });
        } else {
          setState({ status: 'error', error });
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const storageKey =
    state.status === 'ready'
      ? `tf-cart:${state.session.table.number}:${state.session.expiresAt}`
      : null;

  // Another session in this tab: the open socket still listens for the old one.
  const socketSession = useRef(storageKey);
  useEffect(() => {
    if (
      socketSession.current !== null &&
      storageKey !== null &&
      socketSession.current !== storageKey
    ) {
      reconnectGuestSocket();
    }
    if (storageKey !== null) socketSession.current = storageKey;
  }, [storageKey]);

  return (
    <CartScope key={storageKey ?? 'none'} storageKey={storageKey}>
      {(cart, dispatch) => (
        <GuestContext.Provider value={{ state, reload, verify, sessionEnded, cart, dispatch }}>
          {children}
        </GuestContext.Provider>
      )}
    </CartScope>
  );
}

function readStorage(key: string | null): Cart {
  if (key === null) return parseStoredCart(null);
  try {
    return parseStoredCart(window.sessionStorage.getItem(key));
  } catch {
    return parseStoredCart(null);
  }
}

/**
 * One basket per guest session, kept in this tab's sessionStorage so that a
 * reload does not empty it. It never leaves the browser before the order is
 * sent; a new session (another table, a new scan) starts empty.
 */
function CartScope({
  storageKey,
  children,
}: {
  readonly storageKey: string | null;
  readonly children: (cart: Cart, dispatch: (action: CartAction) => void) => ReactNode;
}) {
  const [cart, dispatch] = useReducer(cartReducer, storageKey, readStorage);
  useEffect(() => {
    if (storageKey === null) return;
    try {
      window.sessionStorage.setItem(storageKey, JSON.stringify(cart));
    } catch {
      // Private mode or full storage: the basket still works for this page.
    }
  }, [cart, storageKey]);
  return <>{children(cart, dispatch)}</>;
}
