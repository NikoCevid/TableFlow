import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isUuidV7, uuidv7, uuidv7Timestamp } from './uuid.ts';

describe('uuidv7()', () => {
  it('produces a canonical lowercase version-7, variant-1 UUID', () => {
    const id = uuidv7();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(isUuidV7(id)).toBe(true);
  });

  it('embeds the timestamp', () => {
    const now = Date.UTC(2026, 9, 6, 12, 0, 0, 123);
    expect(uuidv7Timestamp(uuidv7(now))).toBe(now);
    expect(uuidv7(0).startsWith('00000000-0000-7')).toBe(true);
    expect(uuidv7(0xffff_ffff_ffff).startsWith('ffffffff-ffff-7')).toBe(true);
  });

  it('sorts lexicographically by creation time', () => {
    const earlier = uuidv7(1_700_000_000_000);
    const later = uuidv7(1_700_000_000_001);
    expect(earlier < later).toBe(true);
  });

  it('is unique', () => {
    const ids = new Set(Array.from({ length: 10_000 }, () => uuidv7()));
    expect(ids.size).toBe(10_000);
  });

  it.each([-1, 1.5, Number.NaN, 0xffff_ffff_ffff + 1])('rejects timestamp %s', (value) => {
    expect(() => uuidv7(value)).toThrow(RangeError);
  });

  it('property: every timestamp round-trips and yields a valid UUIDv7', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 0xffff_ffff_ffff }), (ms) => {
        const id = uuidv7(ms);
        expect(isUuidV7(id)).toBe(true);
        expect(uuidv7Timestamp(id)).toBe(ms);
      }),
    );
  });

  it('isUuidV7 rejects other versions and malformed input', () => {
    expect(isUuidV7('0199c2f4-7a10-4c3e-9b1d-2f6a4c8e1b07')).toBe(false); // v4
    expect(isUuidV7('0199C2F4-7A10-7C3E-9B1D-2F6A4C8E1B07')).toBe(false); // uppercase
    expect(isUuidV7('0199c2f4-7a10-7c3e-1b1d-2f6a4c8e1b07')).toBe(false); // wrong variant
    expect(isUuidV7('not-a-uuid')).toBe(false);
    expect(isUuidV7(null)).toBe(false);
    expect(() => uuidv7Timestamp('nope')).toThrow(RangeError);
  });
});
