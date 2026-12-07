import { describe, expect, it } from 'vitest';
import hr from '../../../messages/hr.json' with { type: 'json' };
import { needsLocation, readPosition, reportFromError, sameLocation } from './location.ts';

function fakeGeolocation(
  answer: { coords: { latitude: number; longitude: number; accuracy: number } } | { code: number },
): Geolocation & { readonly asked: PositionOptions[] } {
  const asked: PositionOptions[] = [];
  return {
    asked,
    getCurrentPosition(success, failure, options) {
      asked.push(options ?? {});
      if ('coords' in answer) success(answer as unknown as GeolocationPosition);
      else failure?.(answer as unknown as GeolocationPositionError);
    },
    watchPosition: () => 0,
    clearWatch: () => undefined,
  };
}

describe('the location check, on the guest side (A-213 B15)', () => {
  it('sends the position with its accuracy, and asks for a fresh precise one', async () => {
    const geo = fakeGeolocation({ coords: { latitude: 45.8, longitude: 15.9, accuracy: 12 } });
    expect(await readPosition(geo)).toEqual({ latitude: 45.8, longitude: 15.9, accuracy: 12 });
    expect(geo.asked).toEqual([{ enableHighAccuracy: true, timeout: 15_000, maximumAge: 0 }]);
  });

  it('a refusal is REFUSED; a timeout or no fix is UNAVAILABLE; no API at all too', async () => {
    expect(await readPosition(fakeGeolocation({ code: 1 }))).toEqual({ outcome: 'REFUSED' });
    expect(await readPosition(fakeGeolocation({ code: 2 }))).toEqual({ outcome: 'UNAVAILABLE' });
    expect(await readPosition(fakeGeolocation({ code: 3 }))).toEqual({ outcome: 'UNAVAILABLE' });
    expect(reportFromError({ code: 1 })).toEqual({ outcome: 'REFUSED' });
    expect(await readPosition(undefined)).toEqual({ outcome: 'UNAVAILABLE' });
  });

  it('asks only where the venue checks, until the guest is inside or let through', () => {
    expect(needsLocation({ required: false, outcome: null })).toBe(false);
    for (const outcome of [null, 'OUTSIDE', 'REFUSED', 'UNAVAILABLE'] as const) {
      expect(needsLocation({ required: true, outcome })).toBe(true);
    }
    expect(needsLocation({ required: true, outcome: 'INSIDE' })).toBe(false);
    expect(needsLocation({ required: true, outcome: 'STAFF_ALLOWED' })).toBe(false);
  });

  it('says it briefly and plainly, with one button, and claims nothing more', () => {
    expect(hr.guest.location.intro).toBe(
      'Provjeravamo samo jeste li u kafiću. Lokacija se ne sprema i ne dijeli, koristi se samo za ovu provjeru.',
    );
    expect(hr.guest.location.allow).toBe('Dopusti lokaciju');
    // No legal claims on the guest's screen (EXTERNAL VALIDATION REQUIRED, PRIVACY.md).
    expect(JSON.stringify(hr.guest.location)).not.toMatch(/GDPR|zakon|uskla|sukladn/i);
  });
});

describe('reading the session again (A-213 B15)', () => {
  it("a waiter's pass is a change the page must show", () => {
    const outside = { required: true, outcome: 'OUTSIDE' as const };
    expect(sameLocation(outside, { required: true, outcome: 'STAFF_ALLOWED' })).toBe(false);
    expect(sameLocation(outside, { ...outside })).toBe(true);
    expect(sameLocation(outside, { required: false, outcome: 'OUTSIDE' })).toBe(false);
  });
});
