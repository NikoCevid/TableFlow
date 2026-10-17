'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export type Resource<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly value: T }
  | { readonly status: 'error'; readonly error: unknown };

/**
 * Something loaded from the API for an admin page. `reload()` fetches it
 * again (after every change, so the page always shows the server's state and
 * the current versions for If-Match).
 */
export function useResource<T>(
  load: () => Promise<T>,
  deps: readonly unknown[],
): {
  readonly state: Resource<T>;
  readonly reload: () => void;
  /** Reloads; resolves once the new answer (or failure) is in the state. */
  readonly reloaded: () => Promise<void>;
} {
  const [state, setState] = useState<Resource<T>>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const waiting = useRef<(() => void)[]>([]);
  const reload = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);
  const reloaded = useCallback(
    () =>
      new Promise<void>((resolve) => {
        waiting.current.push(resolve);
        setAttempt((n) => n + 1);
      }),
    [],
  );

  useEffect(() => {
    let cancelled = false;
    load().then(
      (value) => {
        if (cancelled) return;
        setState({ status: 'ready', value });
        for (const resolve of waiting.current.splice(0)) resolve();
      },
      (error: unknown) => {
        if (cancelled) return;
        setState((current) => (current.status === 'ready' ? current : { status: 'error', error }));
        for (const resolve of waiting.current.splice(0)) resolve();
      },
    );
    return () => {
      cancelled = true;
    };
    // `load` is a new function on every render; `deps` say when it changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, attempt]);

  return { state, reload, reloaded };
}
