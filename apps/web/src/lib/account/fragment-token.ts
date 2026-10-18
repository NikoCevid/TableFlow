'use client';

import { useEffect, useSyncExternalStore } from 'react';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * The token of an e-mail link (`/reset-password#token=...`). Links carry it in
 * the URL FRAGMENT, which the browser never sends to any server (no access
 * log, no Referer). Anything that is not a well-formed token is ignored.
 */
export function parseTokenFragment(hash: string): string | null {
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash;
  const token = new URLSearchParams(fragment).get('token');
  return token !== null && TOKEN.test(token) ? token : null;
}

// Read once and kept in memory: the fragment is then removed from the address
// bar and the history entry, so the token is not left behind on the device.
// Kept per page, so a reset link's token never reaches the invitation page.
let captured: { readonly path: string; readonly token: string } | null = null;

function snapshot(): string | null {
  const path = window.location.pathname;
  const fresh = parseTokenFragment(window.location.hash);
  if (fresh !== null && (captured?.path !== path || captured.token !== fresh)) {
    captured = { path, token: fresh };
  }
  return captured?.path === path ? captured.token : null;
}

const subscribe = () => () => undefined;

/**
 * The link's token; `undefined` while not known yet (the server render),
 * `null` when the link has none.
 */
export function useFragmentToken(): string | null | undefined {
  const token = useSyncExternalStore(subscribe, snapshot, () => undefined);
  useEffect(() => {
    if (window.location.hash !== '') {
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname + window.location.search,
      );
    }
  }, []);
  return token;
}
