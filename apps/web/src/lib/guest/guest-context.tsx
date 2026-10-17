'use client';

import { ApiError } from '@tableflow/api-client';
import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useReducer,
  useState,
} from 'react';
import { type GuestSession, api, call } from '../api.ts';
import { type Cart, type CartAction, cartReducer, parseStoredCart } from './cart.ts';

export type GuestSessionState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly session: GuestSession }
  /** No session (never scanned), or it ended (time, rotated code, table off). */
  | { readonly status: 'none'; readonly expired: boolean }
  | { readonly status: 'error'; readonly error: unknown };

interface GuestContextValue {
  readonly state: GuestSessionState;
  readonly reload: () => void;
  /** The server said the session is gone (401 on any call). */
  readonly sessionEnded: () => void;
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
  const sessionEnded = useCallback(() => {
    setState({ status: 'none', expired: true });
  }, []);

  useEffect(() => {
    let cancelled = false;
    call(api().GET('/api/v1/guest/session')).then(
      (session) => {
        if (cancelled) return;
        rememberSession(true);
        setState({ status: 'ready', session });
      },
      (error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.code === 'SESSION_EXPIRED') {
          setState({ status: 'none', expired: true });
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

  return (
    <CartScope key={storageKey ?? 'none'} storageKey={storageKey}>
      {(cart, dispatch) => (
        <GuestContext.Provider value={{ state, reload, sessionEnded, cart, dispatch }}>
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
