'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, call } from './api.ts';

/** How long "Poništi" stays on screen. */
export const UNDO_MS = 6000;

export interface AvailabilityNotice {
  readonly productId: string;
  readonly name: string;
  readonly available: boolean;
}

/**
 * Sold out or back on offer, on the server's answer and never optimistically. A
 * change that really happened is announced with a way back for a few seconds;
 * there is no confirmation, because it is so easy to undo.
 */
export function useProductAvailability(venueId: string): {
  readonly notice: AvailabilityNotice | null;
  readonly change: (productId: string, name: string, available: boolean) => Promise<void>;
  readonly undo: () => Promise<void>;
  readonly dismiss: () => void;
} {
  const [notice, setNotice] = useState<AvailabilityNotice | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const dismiss = useCallback(() => {
    clearTimeout(timer.current);
    setNotice(null);
  }, []);

  useEffect(
    () => () => {
      clearTimeout(timer.current);
    },
    [],
  );

  const send = useCallback(
    (productId: string, available: boolean) =>
      call(
        api().PATCH('/api/v1/venues/{venueId}/products/{productId}/availability', {
          params: { path: { venueId, productId } },
          body: { available },
        }),
      ),
    [venueId],
  );

  const change = useCallback(
    async (productId: string, name: string, available: boolean) => {
      const result = await send(productId, available);
      clearTimeout(timer.current);
      // Already so (a colleague was faster): nothing to take back.
      if (!result.changed) {
        setNotice(null);
        return;
      }
      setNotice({ productId, name, available });
      timer.current = setTimeout(() => {
        setNotice(null);
      }, UNDO_MS);
    },
    [send],
  );

  const undo = useCallback(async () => {
    if (notice === null) return;
    dismiss();
    await send(notice.productId, !notice.available);
  }, [notice, dismiss, send]);

  return { notice, change, undo, dismiss };
}
