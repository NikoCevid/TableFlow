'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, call } from './api.ts';
import type { PublishedFloorPlans } from './floor-plan/api.ts';

export interface PublishedPlans {
  /** Null until the first answer. */
  readonly value: PublishedFloorPlans | null;
  readonly error: unknown;
  /** Reads them again (a floor plan event, a reload); the newest request wins. */
  readonly refresh: () => void;
}

/** The venue's published floor plans, as staff read them. */
export function usePublishedPlans(venueId: string): PublishedPlans {
  const [value, setValue] = useState<PublishedFloorPlans | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [round, setRound] = useState(0);
  const latest = useRef(0);

  useEffect(() => {
    latest.current += 1;
    const mine = latest.current;
    call(api().GET('/api/v1/venues/{venueId}/floor-plans', { params: { path: { venueId } } })).then(
      (result) => {
        if (mine !== latest.current) return;
        setValue(result);
        setError(null);
      },
      (failure: unknown) => {
        // What was shown stays: the board keeps working on the last plan it had.
        if (mine === latest.current) setError(failure);
      },
    );
  }, [venueId, round]);

  const refresh = useCallback(() => {
    setRound((n) => n + 1);
  }, []);

  return { value, error, refresh };
}
