import { describe, expect, it } from 'vitest';
import {
  cancelReasonSchema,
  currencySchema,
  cursorPaginationSchema,
  emailSchema,
  guestNoteSchema,
  i18nTextSchema,
  minorUnitsSchema,
  oibSchema,
  opaqueTokenSchema,
  quantitySchema,
  singleLineText,
  timeZoneSchema,
  uuidSchema,
} from './primitives.ts';
import { venueLegalSchema, venueSettingsSchema } from './venue.ts';

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

describe('uuidSchema', () => {
  it('accepts canonical lowercase UUIDs, including UUIDv7', () => {
    expect(ok(uuidSchema, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07')).toBe(true);
  });

  it.each([
    '0199C2F4-7A10-7C3E-9B1D-2F6A4C8E1B07',
    '0199c2f47a107c3e9b1d2f6a4c8e1b07',
    '{0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07}',
    '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b0',
    "0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07' OR 1=1",
    '',
    null,
    1,
  ])('rejects %j', (value) => {
    expect(ok(uuidSchema, value)).toBe(false);
  });
});

describe('minorUnitsSchema and quantitySchema', () => {
  it('accepts integers in range', () => {
    for (const value of [0, 1, 350, 100_000_000]) expect(ok(minorUnitsSchema, value)).toBe(true);
    for (const value of [1, 2, 99]) expect(ok(quantitySchema, value)).toBe(true);
  });

  it.each([-1, 3.5, 100_000_001, Number.NaN, Number.POSITIVE_INFINITY, '350', null])(
    'minorUnitsSchema rejects %j',
    (value) => {
      expect(ok(minorUnitsSchema, value)).toBe(false);
    },
  );

  it.each([0, -1, 100, 1.5, '1', null])('quantitySchema rejects %j', (value) => {
    expect(ok(quantitySchema, value)).toBe(false);
  });
});

describe('currencySchema', () => {
  it('accepts only supported currencies', () => {
    expect(ok(currencySchema, 'EUR')).toBe(true);
    for (const value of ['USD', 'eur', '', null]) expect(ok(currencySchema, value)).toBe(false);
  });
});

describe('emailSchema', () => {
  it('trims and lowercases', () => {
    expect(emailSchema.parse('  Ana.Horvat@Example.COM ')).toBe('ana.horvat@example.com');
  });

  it.each(['', 'a', 'no-at-sign', 'a@', '@b.com', 'a b@c.com', `${'a'.repeat(250)}@b.com`])(
    'rejects %j',
    (value) => {
      expect(ok(emailSchema, value)).toBe(false);
    },
  );
});

describe('oibSchema', () => {
  it('validates the checksum', () => {
    expect(ok(oibSchema, '18683136487')).toBe(true);
    expect(ok(oibSchema, '18683136488')).toBe(false);
    expect(ok(oibSchema, '1868313648')).toBe(false);
  });
});

describe('text helpers', () => {
  it('singleLineText trims and bounds length', () => {
    expect(singleLineText(1, 5).parse('  kava ')).toBe('kava');
    expect(ok(singleLineText(1, 5), '   ')).toBe(false);
    expect(ok(singleLineText(1, 5), 'predugo')).toBe(false);
  });

  it('singleLineText rejects control characters and newlines', () => {
    expect(ok(singleLineText(1, 50), 'line1\nline2')).toBe(false);
    expect(ok(singleLineText(1, 50), 'nul\u0000byte')).toBe(false);
    expect(ok(singleLineText(1, 50), 'tab\there')).toBe(false);
  });

  it('keeps markup as plain text (encoding happens at render time)', () => {
    expect(singleLineText(1, 50).parse('<script>alert(1)</script>')).toBe(
      '<script>alert(1)</script>',
    );
  });

  it('guestNoteSchema allows newlines, max 280 characters', () => {
    expect(ok(guestNoteSchema, 'bez leda\nmolim')).toBe(true);
    expect(ok(guestNoteSchema, 'a'.repeat(280))).toBe(true);
    expect(ok(guestNoteSchema, 'a'.repeat(281))).toBe(false);
    expect(ok(guestNoteSchema, 'bell\u0007')).toBe(false);
    expect(ok(guestNoteSchema, '')).toBe(false);
  });

  it('cancelReasonSchema requires a meaningful reason', () => {
    expect(ok(cancelReasonSchema, 'Gost je otišao')).toBe(true);
    expect(ok(cancelReasonSchema, 'x')).toBe(false);
    expect(ok(cancelReasonSchema, '   ')).toBe(false);
    expect(ok(cancelReasonSchema, 'a'.repeat(501))).toBe(false);
  });
});

describe('i18nTextSchema', () => {
  const name = i18nTextSchema(120);

  it('requires hr and accepts supported optional locales', () => {
    expect(name.parse({ hr: ' Kava s mlijekom ' })).toEqual({ hr: 'Kava s mlijekom' });
    expect(ok(name, { hr: 'Kava', en: 'Coffee', de: 'Kaffee', it: 'Caffè' })).toBe(true);
  });

  it.each([
    {},
    { en: 'Coffee' },
    { hr: '' },
    { hr: '   ' },
    { hr: 'Kava', fr: 'Café' },
    { hr: 'Kava', en: '' },
    { hr: 'a'.repeat(121) },
    { hr: 123 },
    'Kava',
    null,
  ])('rejects %j', (value) => {
    expect(ok(name, value)).toBe(false);
  });

  it('multiline variant allows newlines', () => {
    expect(ok(i18nTextSchema(500, true), { hr: 'Red 1\nRed 2' })).toBe(true);
    expect(ok(i18nTextSchema(500), { hr: 'Red 1\nRed 2' })).toBe(false);
  });
});

describe('timeZoneSchema and opaqueTokenSchema', () => {
  it('accepts IANA zones only', () => {
    expect(ok(timeZoneSchema, 'Europe/Zagreb')).toBe(true);
    expect(ok(timeZoneSchema, 'UTC')).toBe(true);
    expect(ok(timeZoneSchema, 'Europe/Atlantis')).toBe(false);
    expect(ok(timeZoneSchema, '')).toBe(false);
  });

  it('accepts exactly 43 base64url characters', () => {
    expect(ok(opaqueTokenSchema, 'A'.repeat(43))).toBe(true);
    expect(ok(opaqueTokenSchema, `${'a'.repeat(41)}_-`)).toBe(true);
    expect(ok(opaqueTokenSchema, 'A'.repeat(42))).toBe(false);
    expect(ok(opaqueTokenSchema, 'A'.repeat(44))).toBe(false);
    expect(ok(opaqueTokenSchema, `${'A'.repeat(42)}+`)).toBe(false);
    expect(ok(opaqueTokenSchema, `${'A'.repeat(42)}=`)).toBe(false);
  });
});

describe('cursorPaginationSchema', () => {
  it('coerces query strings and applies the default limit', () => {
    expect(cursorPaginationSchema.parse({})).toEqual({ limit: 25 });
    expect(
      cursorPaginationSchema.parse({ limit: '50', cursor: '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07' }),
    ).toEqual({ limit: 50, cursor: '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07' });
  });

  it.each([
    { limit: '0' },
    { limit: '101' },
    { limit: 'abc' },
    { limit: '2.5' },
    { cursor: 'x' },
    { page: '2' },
  ])('rejects %j', (value) => {
    expect(ok(cursorPaginationSchema, value)).toBe(false);
  });
});

describe('venue schemas', () => {
  const settings = {
    name: 'Kafić Demo',
    address: 'Ilica 1',
    city: 'Zagreb',
    postalCode: '10000',
    contactEmail: 'Info@Kafic.example',
    contactPhone: '+385 1 234 5678',
    timezone: 'Europe/Zagreb',
    acceptanceMode: 'MANUAL',
    businessDayCutoffMinutes: 300,
    guestSessionTtlMinutes: 180,
    guestSessionIdleMinutes: 30,
    unacknowledgedAlertSeconds: 60,
    locationCheck: false,
    latitude: null,
    longitude: null,
    locationRadiusM: 150,
  };

  it('accepts valid settings and normalises the email', () => {
    expect(venueSettingsSchema.parse(settings).contactEmail).toBe('info@kafic.example');
  });

  it("does not pause the venue's ordering: that has its own route (A-213)", () => {
    expect(venueSettingsSchema.safeParse({ ...settings, orderingEnabled: false }).success).toBe(
      false,
    );
  });

  it.each([
    { businessDayCutoffMinutes: -1 },
    { businessDayCutoffMinutes: 1440 },
    { guestSessionTtlMinutes: 14 },
    { guestSessionTtlMinutes: 1441 },
    { guestSessionIdleMinutes: 9 },
    { guestSessionIdleMinutes: 181 },
    { guestSessionIdleMinutes: 30.5 },
    { unacknowledgedAlertSeconds: 9 },
    { unacknowledgedAlertSeconds: 3601 },
    { acceptanceMode: 'SOMETIMES' },
    { timezone: 'Mars/Olympus' },
    { name: '' },
    // A-213 B15: the venue's position and the radius.
    { latitude: 90.0001 },
    { longitude: -180.5 },
    { latitude: '45.8' },
    { locationRadiusM: 49 },
    { locationRadiusM: 1001 },
    { locationCheck: 'yes' },
  ])('rejects out-of-range setting %j', (override) => {
    expect(ok(venueSettingsSchema, { ...settings, ...override })).toBe(false);
  });

  it('refuses tenant or status fields smuggled into the body', () => {
    expect(
      ok(venueSettingsSchema, { ...settings, id: '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07' }),
    ).toBe(false);
    expect(ok(venueSettingsSchema, { ...settings, status: 'ACTIVE' })).toBe(false);
    expect(ok(venueSettingsSchema, { ...settings, oib: '18683136487' })).toBe(false);
    expect(ok(venueSettingsSchema, { ...settings, currency: 'USD' })).toBe(false);
  });

  it('legal data needs a valid OIB or null', () => {
    expect(ok(venueLegalSchema, { legalName: 'Demo d.o.o.', oib: '18683136487' })).toBe(true);
    expect(ok(venueLegalSchema, { legalName: null, oib: null })).toBe(true);
    expect(ok(venueLegalSchema, { legalName: 'Demo d.o.o.', oib: '12345678901' })).toBe(false);
  });
});

describe('zod configuration', () => {
  it('never generates code (strict CSP without unsafe-eval, A-176)', async () => {
    const { globalConfig } = await import('zod/v4/core');
    expect(globalConfig.jitless).toBe(true);
  });
});
