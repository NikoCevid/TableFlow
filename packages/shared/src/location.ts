import type { LocationOutcome } from '@tableflow/types';

/**
 * The location check of A-213 B15, arithmetic only. The server runs it on the
 * position a guest's phone reports and keeps the outcome alone; the position
 * itself is never stored, logged or audited.
 */

/** The radius a venue may set, in metres (mirrors `venues_location_radius_range`). */
export const LOCATION_RADIUS = { min: 50, max: 1000, default: 150 } as const;

/** Mean Earth radius (IUGG), metres. */
const EARTH_RADIUS_M = 6_371_008.8;

export interface Position {
  readonly latitude: number;
  readonly longitude: number;
}

const radians = (degrees: number) => (degrees * Math.PI) / 180;

/**
 * Great-circle distance in metres (haversine). Accurate to well under a metre
 * at the distances that matter here; never negative; symmetric.
 */
export function distanceMetres(a: Position, b: Position): number {
  const dLat = radians(b.latitude - a.latitude);
  const dLon = radians(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(dLon / 2) ** 2;
  // atan2 rather than asin: stable near antipodal points too. Rounding can
  // push h a hair outside [0, 1].
  const bounded = Math.min(1, Math.max(0, h));
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(bounded), Math.sqrt(1 - bounded));
}

/**
 * What a reported position means for a venue:
 *  - UNAVAILABLE when the phone's own accuracy is coarser than the radius (a
 *    position that vague says nothing about being in the café);
 *  - INSIDE when the reported point lies within the radius;
 *  - OUTSIDE otherwise.
 * The edge counts as inside.
 */
export function locationOutcomeFor(
  venue: Position,
  radiusMetres: number,
  reported: Position & { readonly accuracyMetres: number },
): Extract<LocationOutcome, 'INSIDE' | 'OUTSIDE' | 'UNAVAILABLE'> {
  if (!(reported.accuracyMetres >= 0) || reported.accuracyMetres > radiusMetres) {
    return 'UNAVAILABLE';
  }
  return distanceMetres(venue, reported) <= radiusMetres ? 'INSIDE' : 'OUTSIDE';
}

/** Outcomes that let a session order when the venue checks location. */
export function locationLetsOrder(
  outcome: LocationOutcome | null,
): outcome is 'INSIDE' | 'STAFF_ALLOWED' {
  return outcome === 'INSIDE' || outcome === 'STAFF_ALLOWED';
}
