import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { businessDate, localDateTime } from './business-day.ts';

const ZAGREB = 'Europe/Zagreb';
const at = (iso: string) => new Date(iso);

describe('businessDate', () => {
  it('before the cut-off an order belongs to the previous day', () => {
    // 2026-10-06 is summer time in Zagreb (UTC+2).
    expect(businessDate(at('2026-10-06T02:59:00Z'), ZAGREB, 300)).toBe('2026-10-05'); // 04:59 local
    expect(businessDate(at('2026-10-06T03:00:00Z'), ZAGREB, 300)).toBe('2026-10-06'); // 05:00 local
    expect(businessDate(at('2026-10-06T21:59:00Z'), ZAGREB, 300)).toBe('2026-10-06'); // 23:59 local
    expect(businessDate(at('2026-10-06T22:00:00Z'), ZAGREB, 300)).toBe('2026-10-06'); // 00:00 local, next day
    expect(businessDate(at('2026-10-06T23:30:00Z'), ZAGREB, 300)).toBe('2026-10-06'); // 01:30 local
  });

  it("a cut-off of 0 is the plain local date, in the venue's zone and not in UTC", () => {
    expect(businessDate(at('2026-10-06T22:30:00Z'), ZAGREB, 0)).toBe('2026-10-07');
    expect(businessDate(at('2026-10-06T21:59:59Z'), ZAGREB, 0)).toBe('2026-10-06');
    expect(businessDate(at('2026-10-06T22:30:00Z'), 'UTC', 0)).toBe('2026-10-06');
  });

  it('the day starts at the same LOCAL time when the clocks change', () => {
    // Spring forward: 2026-03-29, 02:00 -> 03:00. Winter time (UTC+1) until then.
    expect(businessDate(at('2026-03-29T00:30:00Z'), ZAGREB, 300)).toBe('2026-03-28'); // 01:30 local (UTC+1)
    expect(businessDate(at('2026-03-29T02:59:00Z'), ZAGREB, 300)).toBe('2026-03-28'); // 04:59 local (UTC+2)
    expect(businessDate(at('2026-03-29T03:00:00Z'), ZAGREB, 300)).toBe('2026-03-29'); // 05:00 local (UTC+2)
    // Fall back: 2026-10-25, 03:00 -> 02:00. Summer time (UTC+2) until then.
    expect(businessDate(at('2026-10-25T03:59:00Z'), ZAGREB, 300)).toBe('2026-10-24'); // 04:59 local (UTC+1)
    expect(businessDate(at('2026-10-25T04:00:00Z'), ZAGREB, 300)).toBe('2026-10-25'); // 05:00 local (UTC+1)
  });

  it('a cut-off inside the hour that happens twice in autumn: the day starts at its first pass and stays', () => {
    // 2026-10-25: 03:00 summer time becomes 02:00 winter time. Cut-off 02:30.
    const day = (iso: string) => businessDate(at(iso), ZAGREB, 150);
    expect(day('2026-10-25T00:29:00Z')).toBe('2026-10-24'); // 02:29, first pass
    expect(day('2026-10-25T00:30:00Z')).toBe('2026-10-25'); // 02:30, first pass: the day begins
    expect(day('2026-10-25T00:59:00Z')).toBe('2026-10-25'); // 02:59, first pass
    expect(day('2026-10-25T01:00:00Z')).toBe('2026-10-25'); // 02:00, second pass: still the new day
    expect(day('2026-10-25T01:29:00Z')).toBe('2026-10-25'); // 02:29, second pass
    expect(day('2026-10-25T02:00:00Z')).toBe('2026-10-25');
    // A cut-off of 02:59 is reached for exactly one minute of the first pass.
    expect(businessDate(at('2026-10-25T00:58:59Z'), ZAGREB, 179)).toBe('2026-10-24');
    expect(businessDate(at('2026-10-25T00:59:00Z'), ZAGREB, 179)).toBe('2026-10-25');
    expect(businessDate(at('2026-10-25T01:30:00Z'), ZAGREB, 179)).toBe('2026-10-25');
    // In spring the skipped hour simply never shows the cut-off; the day starts at 03:00.
    expect(businessDate(at('2026-03-29T00:59:00Z'), ZAGREB, 150)).toBe('2026-03-28'); // 01:59
    expect(businessDate(at('2026-03-29T01:00:00Z'), ZAGREB, 150)).toBe('2026-03-29'); // 03:00
  });

  it('crosses month and year boundaries', () => {
    expect(businessDate(at('2027-01-01T01:00:00Z'), ZAGREB, 300)).toBe('2026-12-31');
    expect(businessDate(at('2026-03-01T02:00:00Z'), ZAGREB, 300)).toBe('2026-02-28');
    expect(businessDate(at('2028-03-01T02:00:00Z'), ZAGREB, 300)).toBe('2028-02-29');
  });

  it('refuses an invalid cut-off or time zone', () => {
    for (const cutoff of [-1, 1440, 1.5, Number.NaN]) {
      expect(() => businessDate(at('2026-10-06T12:00:00Z'), ZAGREB, cutoff)).toThrow(RangeError);
    }
    expect(() => businessDate(at('2026-10-06T12:00:00Z'), 'Mars/Olympus', 300)).toThrow(RangeError);
    expect(() => businessDate(new Date(Number.NaN), ZAGREB, 300)).toThrow(RangeError);
  });

  it('property: the business date is the local date of (local time minus the cut-off)', () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date('2020-01-01T00:00:00Z'),
          max: new Date('2035-12-31T00:00:00Z'),
          noInvalidDate: true,
        }),
        fc.integer({ min: 0, max: 1439 }),
        (instant, cutoff) => {
          const result = businessDate(instant, ZAGREB, cutoff);
          const local = localDateTime(instant, ZAGREB);
          // The repeated autumn hour has its own rule (tested above).
          const twoHoursAgo = localDateTime(new Date(instant.getTime() - 7_200_000), ZAGREB);
          if (twoHoursAgo.minuteOfDay + 120 !== local.minuteOfDay && local.minuteOfDay >= 120)
            return true;
          const localDate = `${String(local.year)}-${String(local.month).padStart(2, '0')}-${String(local.day).padStart(2, '0')}`;
          if (local.minuteOfDay >= cutoff) return result === localDate;
          // Exactly one calendar day earlier.
          const previous = new Date(`${localDate}T00:00:00Z`);
          previous.setUTCDate(previous.getUTCDate() - 1);
          return result === previous.toISOString().slice(0, 10);
        },
      ),
      { numRuns: 2000 },
    );
  });

  it('property: never backwards around the clock changes, for every cut-off', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('2026-10-25T00:00:00Z', '2026-03-29T00:00:00Z', '2027-10-31T00:00:00Z'),
        fc.integer({ min: -180, max: 240 }),
        fc.integer({ min: 1, max: 180 }),
        // Any cut-off, and often one inside the hours where the clocks change.
        fc.oneof(fc.integer({ min: 0, max: 1439 }), fc.integer({ min: 110, max: 190 })),
        (change, offset, later, cutoff) => {
          const instant = new Date(new Date(change).getTime() + offset * 60_000);
          const next = new Date(instant.getTime() + later * 60_000);
          return businessDate(next, ZAGREB, cutoff) >= businessDate(instant, ZAGREB, cutoff);
        },
      ),
      { numRuns: 5000 },
    );
  });

  it('property: business dates never go backwards as time moves forward', () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date('2024-01-01T00:00:00Z'),
          max: new Date('2030-12-31T00:00:00Z'),
          noInvalidDate: true,
        }),
        fc.integer({ min: 1, max: 3 * 24 * 60 }),
        fc.integer({ min: 0, max: 1439 }),
        (instant, minutesLater, cutoff) => {
          const later = new Date(instant.getTime() + minutesLater * 60_000);
          return businessDate(later, ZAGREB, cutoff) >= businessDate(instant, ZAGREB, cutoff);
        },
      ),
      { numRuns: 2000 },
    );
  });
});
