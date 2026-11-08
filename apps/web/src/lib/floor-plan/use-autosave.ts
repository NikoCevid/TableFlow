'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { isConflict } from './api.ts';
import type { FloorPlanDocument } from './elements.ts';

/** Saved this long after the last change: a drag is one save, not fifty. */
export const AUTOSAVE_DELAY_MS = 700;

export type SaveStatus =
  | { readonly kind: 'saved' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'saving' }
  | { readonly kind: 'error'; readonly error: unknown }
  /** Changed elsewhere: never written over; the page offers the newer version. */
  | { readonly kind: 'conflict' };

/**
 * Saves the draft by itself while the plan is unlocked. One save at a time, in
 * order, always with the version the server gave last (If-Match). `flush()`
 * waits until what is on screen is saved, for publishing.
 */
export function useAutosave({
  enabled,
  document,
  revision,
  version,
  save,
  onSaved,
}: {
  readonly enabled: boolean;
  readonly document: FloorPlanDocument;
  /** Raised by every change the user makes. */
  readonly revision: number;
  /** The plan's version, as the page knows it. */
  readonly version: number;
  readonly save: (version: number, document: FloorPlanDocument) => Promise<{ version: number }>;
  readonly onSaved: (version: number) => void;
}): {
  readonly status: SaveStatus;
  readonly retry: () => void;
  readonly flush: () => Promise<boolean>;
  /** The page loaded a document from the server: nothing of it is unsaved. */
  readonly reset: (revision: number) => void;
} {
  const [status, setStatus] = useState<SaveStatus>({ kind: 'saved' });
  const latest = useRef({ document, revision, version, save, onSaved });
  const savedRevision = useRef(revision);
  const running = useRef<Promise<boolean> | null>(null);
  const blocked = useRef(false);

  useEffect(() => {
    latest.current = { document, revision, version, save, onSaved };
  });

  const run = useCallback((): Promise<boolean> => {
    if (running.current !== null) return running.current;
    const step = async (): Promise<boolean> => {
      for (;;) {
        const { document: doc, revision: rev, version: ver } = latest.current;
        if (rev === savedRevision.current) {
          setStatus({ kind: 'saved' });
          return true;
        }
        if (blocked.current) return false;
        setStatus({ kind: 'saving' });
        try {
          const answer = await latest.current.save(ver, doc);
          savedRevision.current = rev;
          latest.current.version = answer.version;
          latest.current.onSaved(answer.version);
        } catch (error) {
          if (isConflict(error)) {
            blocked.current = true;
            setStatus({ kind: 'conflict' });
          } else {
            setStatus({ kind: 'error', error });
          }
          return false;
        }
      }
    };
    const promise = step().finally(() => {
      running.current = null;
    });
    running.current = promise;
    return promise;
  }, []);

  useEffect(() => {
    if (!enabled || revision === savedRevision.current || blocked.current) return;
    setStatus((current) => (current.kind === 'error' ? current : { kind: 'pending' }));
    const timer = setTimeout(() => {
      void run();
    }, AUTOSAVE_DELAY_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [enabled, revision, run]);

  const reset = useCallback((rev: number) => {
    savedRevision.current = rev;
    blocked.current = false;
    setStatus({ kind: 'saved' });
  }, []);

  const flush = useCallback(async () => {
    if (running.current !== null) await running.current;
    return run();
  }, [run]);

  return {
    status,
    retry: () => {
      void run();
    },
    flush,
    reset,
  };
}
