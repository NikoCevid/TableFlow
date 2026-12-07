import { describe, expect, it } from 'vitest';
import {
  createGuestSessionSchema,
  guestLocationSchema,
  createTableSchema,
  rotateQrSchema,
  updateTableSchema,
} from './table.ts';

const keys = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.success ? [] : (result.error?.issues.map((issue) => issue.message) ?? []);

describe('createTableSchema', () => {
  it('needs only a number and trims it', () => {
    expect(createTableSchema.parse({ number: '  7 ' })).toEqual({ number: '7' });
  });

  it('accepts every optional field, including explicit nulls', () => {
    const input = {
      number: 'Šank 1',
      name: 'Kod prozora',
      capacity: 4,
      area: 'Terasa',
      active: false,
      orderingEnabled: false,
    };
    expect(createTableSchema.parse(input)).toEqual(input);
    expect(
      createTableSchema.parse({ number: '1', name: null, capacity: null, area: null }),
    ).toEqual({
      number: '1',
      name: null,
      capacity: null,
      area: null,
    });
  });

  it.each([
    [{}, 'Invalid input: expected string, received undefined'],
    [{ number: '' }, 'too_short'],
    [{ number: '   ' }, 'too_short'],
    [{ number: 'x'.repeat(17) }, 'too_long'],
    [{ number: 'a\nb' }, 'control_characters'],
    [{ number: '1', name: '' }, 'too_short'],
    [{ number: '1', name: 'n'.repeat(81) }, 'too_long'],
    [{ number: '1', area: 'a'.repeat(81) }, 'too_long'],
    [{ number: '1', capacity: 0 }, 'too_small'],
    [{ number: '1', capacity: 1001 }, 'too_large'],
    [{ number: '1', capacity: 2.5 }, 'must_be_integer'],
    [{ number: '1', capacity: '4' }, 'must_be_integer'],
    [{ number: '1', active: 'yes' }, 'must_be_boolean'],
    [{ number: 7 }, 'Invalid input: expected string, received number'],
  ])('rejects %j (%s)', (input, message) => {
    expect(keys(createTableSchema.safeParse(input))).toContain(message);
  });

  it.each([{ venueId: 'x' }, { id: 'x' }, { version: 3 }, { deletedAt: null }, { qrToken: 'x' }])(
    'refuses the server-controlled field %j',
    (extra) => {
      expect(createTableSchema.safeParse({ number: '1', ...extra }).success).toBe(false);
    },
  );
});

describe('updateTableSchema', () => {
  it('accepts any single field', () => {
    for (const input of [
      { number: '8' },
      { name: null },
      { capacity: 6 },
      { area: 'Unutra' },
      { active: false },
    ]) {
      expect(updateTableSchema.parse(input)).toEqual(input);
    }
  });

  it('does not pause ordering: that is PUT .../ordering (A-212 B, A-213)', () => {
    expect(updateTableSchema.safeParse({ orderingEnabled: false }).success).toBe(false);
  });

  it('needs at least one field', () => {
    expect(keys(updateTableSchema.safeParse({}))).toEqual(['nothing_to_update']);
  });

  it('refuses unknown and server-controlled fields', () => {
    for (const input of [{ version: 1 }, { venueId: 'x' }, { number: '1', deletedAt: 'now' }]) {
      expect(updateTableSchema.safeParse(input).success).toBe(false);
    }
  });

  it('a number cannot be cleared', () => {
    expect(updateTableSchema.safeParse({ number: null }).success).toBe(false);
  });
});

describe('rotateQrSchema', () => {
  it('defaults to no grace period: the old code stops working at once', () => {
    expect(rotateQrSchema.parse({})).toEqual({ graceMinutes: 0 });
  });

  it('accepts 0 to 1440 minutes', () => {
    expect(rotateQrSchema.parse({ graceMinutes: 0 }).graceMinutes).toBe(0);
    expect(rotateQrSchema.parse({ graceMinutes: 1440 }).graceMinutes).toBe(1440);
  });

  it.each([-1, 1441, 1.5, '60', null])('rejects graceMinutes %j', (graceMinutes) => {
    expect(rotateQrSchema.safeParse({ graceMinutes }).success).toBe(false);
  });

  it('refuses unknown fields (nobody chooses the token)', () => {
    expect(rotateQrSchema.safeParse({ token: 'x'.repeat(43) }).success).toBe(false);
  });
});

describe('createGuestSessionSchema', () => {
  it('accepts exactly a 43-character base64url token', () => {
    const token = 'aB3_-'.repeat(8) + 'xyz';
    expect(createGuestSessionSchema.parse({ token })).toEqual({ token });
  });

  it.each([
    {},
    { token: '' },
    { token: 'short' },
    { token: 'a'.repeat(44) },
    { token: `${'a'.repeat(42)}=` },
    { token: `${'a'.repeat(42)}/` },
    { token: 12345 },
    { token: 'a'.repeat(43), tableId: 'x' },
    { token: 'a'.repeat(43), venueId: 'x' },
  ])('rejects %j', (input) => {
    expect(createGuestSessionSchema.safeParse(input).success).toBe(false);
  });
});

describe('guestLocationSchema (A-213 B15)', () => {
  it('takes a position with its accuracy, or why there is none', () => {
    const position = { latitude: 45.81, longitude: 15.97, accuracy: 12 };
    expect(guestLocationSchema.parse(position)).toEqual(position);
    expect(guestLocationSchema.parse({ outcome: 'REFUSED' })).toEqual({ outcome: 'REFUSED' });
    expect(guestLocationSchema.parse({ outcome: 'UNAVAILABLE' })).toEqual({
      outcome: 'UNAVAILABLE',
    });
  });

  it.each([
    {},
    { latitude: 45.81, longitude: 15.97 },
    { latitude: 91, longitude: 15.97, accuracy: 5 },
    { latitude: 45.81, longitude: 15.97, accuracy: -1 },
    { latitude: 45.81, longitude: 15.97, accuracy: 5, extra: 1 },
    // A guest cannot claim to be inside, nor a pass from staff.
    { outcome: 'INSIDE' },
    { outcome: 'STAFF_ALLOWED' },
    { latitude: 45.81, longitude: 15.97, accuracy: 5, outcome: 'REFUSED' },
  ])('refuses %j', (input) => {
    expect(guestLocationSchema.safeParse(input).success).toBe(false);
  });

  it('a refusal names fields, never the values sent', () => {
    const result = guestLocationSchema.safeParse({
      latitude: 45.123456789,
      longitude: 915.987654321,
      accuracy: 5,
    });
    expect(result.success).toBe(false);
    expect(
      JSON.stringify(result.error?.issues.map(({ path, message }) => ({ path, message }))),
    ).not.toMatch(/123456789|987654321/);
  });
});
