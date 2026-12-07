import type { LocationOutcome } from '@tableflow/types';

/**
 * The guest's side of the location check (A-213 B15). The browser is asked
 * for its position only when the guest taps "Dopusti lokaciju"; the position
 * goes to the server once, in one request, and is kept nowhere here (no
 * state, no storage): the server answers with the outcome alone.
 */

export type LocationReport =
  | { readonly latitude: number; readonly longitude: number; readonly accuracy: number }
  | { readonly outcome: 'REFUSED' | 'UNAVAILABLE' };

/** The Geolocation API's PERMISSION_DENIED. */
const PERMISSION_DENIED = 1;

/** Why there is no position: the guest (or the browser for them) said no, or the phone could not tell. */
export function reportFromError(error: { readonly code: number }): LocationReport {
  return { outcome: error.code === PERMISSION_DENIED ? 'REFUSED' : 'UNAVAILABLE' };
}

/** What the browser says, as the one report the server takes. Never rejects. */
export function readPosition(
  geolocation: Geolocation | undefined = typeof navigator === 'undefined'
    ? undefined
    : navigator.geolocation,
): Promise<LocationReport> {
  if (geolocation === undefined) return Promise.resolve({ outcome: 'UNAVAILABLE' });
  return new Promise((resolve) => {
    geolocation.getCurrentPosition(
      (position) => {
        resolve({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          accuracy: position.coords.accuracy,
        });
      },
      (error) => {
        resolve(reportFromError(error));
      },
      // A fresh, precise fix: an old one could be from before the guest arrived.
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 },
    );
  });
}

/** Must the guest be checked before this basket can be sent? */
export function needsLocation(location: {
  readonly required: boolean;
  readonly outcome: LocationOutcome | null;
}): boolean {
  return location.required && location.outcome !== 'INSIDE' && location.outcome !== 'STAFF_ALLOWED';
}

/** The same location check, as the guest sees it (a pass from staff is a change). */
export function sameLocation(
  a: { readonly required: boolean; readonly outcome: LocationOutcome | null },
  b: { readonly required: boolean; readonly outcome: LocationOutcome | null },
): boolean {
  return a.required === b.required && a.outcome === b.outcome;
}
