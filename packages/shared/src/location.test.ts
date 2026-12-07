import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  LOCATION_RADIUS,
  type Position,
  distanceMetres,
  locationLetsOrder,
  locationOutcomeFor,
} from './location.ts';

/** Positions away from the poles, where a café can be (and the arithmetic is tame). */
const position = fc.record({
  latitude: fc.double({ min: -80, max: 80, noNaN: true }),
  longitude: fc.double({ min: -180, max: 180, noNaN: true }),
});
const radius = fc.integer({ min: LOCATION_RADIUS.min, max: LOCATION_RADIUS.max });

/** A point `metres` north of `from` (one degree of latitude ≈ 111.2 km everywhere). */
function north(from: Position, metres: number): Position {
  return { latitude: from.latitude + metres / 111_195, longitude: from.longitude };
}

describe('the radius arithmetic of the location check (A-213 B15)', () => {
  it('knows a real distance: Zagreb main square to the cathedral is about 360 m', () => {
    const square = { latitude: 45.81315, longitude: 15.97705 };
    const cathedral = { latitude: 45.81449, longitude: 15.98135 };
    expect(distanceMetres(square, cathedral)).toBeGreaterThan(340);
    expect(distanceMetres(square, cathedral)).toBeLessThan(380);
  });

  it('distance is zero to itself, never negative, and symmetric', () => {
    fc.assert(
      fc.property(position, position, (a, b) => {
        expect(distanceMetres(a, a)).toBe(0);
        const ab = distanceMetres(a, b);
        expect(ab).toBeGreaterThanOrEqual(0);
        expect(Math.abs(ab - distanceMetres(b, a))).toBeLessThan(1e-6);
      }),
    );
  });

  it('obeys the triangle inequality, at the distances a café cares about', () => {
    // Nearby points (within about 50 km): haversine loses precision only near
    // antipodal points, which no radius of 50 to 1000 m ever meets.
    const offset = fc.record({
      latitude: fc.double({ min: -0.5, max: 0.5, noNaN: true }),
      longitude: fc.double({ min: -0.5, max: 0.5, noNaN: true }),
    });
    const near = (from: Position, by: Position): Position => ({
      latitude: from.latitude + by.latitude,
      longitude: from.longitude + by.longitude,
    });
    fc.assert(
      fc.property(position, offset, offset, (a, ob, oc) => {
        const b = near(a, ob);
        const c = near(a, oc);
        expect(distanceMetres(a, c)).toBeLessThanOrEqual(
          distanceMetres(a, b) + distanceMetres(b, c) + 1e-6,
        );
      }),
    );
  });

  it('a point moved north by d metres is d metres away (within 0.5 %)', () => {
    fc.assert(
      fc.property(position, fc.integer({ min: 1, max: 5000 }), (from, metres) => {
        const to = north(from, metres);
        expect(Math.abs(distanceMetres(from, to) - metres)).toBeLessThan(metres * 0.005 + 0.01);
      }),
    );
  });

  it('inside within the radius, outside beyond it; a vague position is unavailable', () => {
    fc.assert(
      fc.property(
        position,
        radius,
        fc.double({ min: 0, max: 0.95, noNaN: true }),
        fc.double({ min: 1.05, max: 20, noNaN: true }),
        (venue, metres, near, far) => {
          const precise = { accuracyMetres: 10 };
          expect(
            locationOutcomeFor(venue, metres, { ...north(venue, metres * near), ...precise }),
          ).toBe('INSIDE');
          expect(
            locationOutcomeFor(venue, metres, { ...north(venue, metres * far), ...precise }),
          ).toBe('OUTSIDE');
          // Accuracy coarser than the radius: unavailable, wherever the point is.
          expect(locationOutcomeFor(venue, metres, { ...venue, accuracyMetres: metres + 1 })).toBe(
            'UNAVAILABLE',
          );
        },
      ),
    );
  });

  it('a larger radius never turns inside into outside (monotone)', () => {
    fc.assert(
      fc.property(position, position, radius, radius, (venue, guest, r1, r2) => {
        const [small, large] = r1 <= r2 ? [r1, r2] : [r2, r1];
        const reported = { ...guest, accuracyMetres: 0 };
        if (locationOutcomeFor(venue, small, reported) === 'INSIDE') {
          expect(locationOutcomeFor(venue, large, reported)).toBe('INSIDE');
        }
      }),
    );
  });

  it('accuracy that is not a number, or negative, is unavailable', () => {
    const venue = { latitude: 45.8, longitude: 15.9 };
    for (const accuracyMetres of [Number.NaN, -1]) {
      expect(locationOutcomeFor(venue, 150, { ...venue, accuracyMetres })).toBe('UNAVAILABLE');
    }
  });

  it('only inside, or a pass from staff, lets a session order', () => {
    expect(
      (['INSIDE', 'OUTSIDE', 'REFUSED', 'UNAVAILABLE', 'STAFF_ALLOWED', null] as const).filter(
        locationLetsOrder,
      ),
    ).toEqual(['INSIDE', 'STAFF_ALLOWED']);
  });
});
