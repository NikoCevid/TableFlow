import { describe, expect, it } from 'vitest';
import {
  createCategorySchema,
  createMediaUploadSchema,
  createModifierGroupSchema,
  createModifierSchema,
  createProductSchema,
  updateCategorySchema,
  updateModifierGroupSchema,
  updateModifierSchema,
  updateProductSchema,
} from './menu.ts';

const ID = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';
const OTHER_ID = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b08';

const messages = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.success ? [] : (result.error?.issues.map((issue) => issue.message) ?? []);

describe('names and descriptions', () => {
  it('Croatian is mandatory, other supported locales are optional, values are trimmed', () => {
    expect(createCategorySchema.parse({ name: { hr: '  Kava ' } })).toEqual({
      name: { hr: 'Kava' },
    });
    expect(
      createCategorySchema.parse({ name: { hr: 'Kava', en: 'Coffee', de: 'Kaffee', it: 'Caffè' } })
        .name,
    ).toEqual({ hr: 'Kava', en: 'Coffee', de: 'Kaffee', it: 'Caffè' });
  });

  it.each([
    [{}, 'Invalid input: expected object, received undefined'],
    [{ name: 'Kava' }, 'Invalid input: expected object, received string'],
    [{ name: {} }, 'Invalid input: expected string, received undefined'],
    [{ name: { en: 'Coffee' } }, 'Invalid input: expected string, received undefined'],
    [{ name: { hr: '' } }, 'too_short'],
    [{ name: { hr: '   ' } }, 'too_short'],
    [{ name: { hr: 'x'.repeat(121) } }, 'too_long'],
    [{ name: { hr: 'Kava', en: '' } }, 'too_short'],
    [{ name: { hr: 'Ka\nva' } }, 'control_characters'],
  ])('rejects the category %j', (input, message) => {
    expect(messages(createCategorySchema.safeParse(input))).toContain(message);
  });

  it('rejects a locale that is not supported', () => {
    expect(createCategorySchema.safeParse({ name: { hr: 'Kava', fr: 'Café' } }).success).toBe(
      false,
    );
  });

  it('text is stored as written: markup is not interpreted, removed or rejected', () => {
    const markup = '<b>Kava</b> & <script>alert(1)</script>';
    expect(createCategorySchema.parse({ name: { hr: markup } }).name.hr).toBe(markup);
  });

  it('a description may span lines and be 2000 characters long; a name may not', () => {
    const base = { categoryId: ID, name: { hr: 'Espresso' }, priceGross: 180 };
    expect(
      createProductSchema.parse({ ...base, description: { hr: 'Prvi red\nDrugi red' } })
        .description,
    ).toEqual({ hr: 'Prvi red\nDrugi red' });
    expect(
      createProductSchema.safeParse({ ...base, description: { hr: 'x'.repeat(2001) } }).success,
    ).toBe(false);
    expect(
      createProductSchema.safeParse({ ...base, description: { hr: 'a\u0000b' } }).success,
    ).toBe(false);
  });
});

describe('categories', () => {
  it('update accepts any single field and needs at least one', () => {
    for (const input of [{ name: { hr: 'Sokovi' } }, { sortOrder: 5 }, { active: false }]) {
      expect(updateCategorySchema.parse(input)).toEqual(input);
    }
    expect(messages(updateCategorySchema.safeParse({}))).toEqual(['nothing_to_update']);
  });

  it.each([{ sortOrder: -1 }, { sortOrder: 100_001 }, { sortOrder: 1.5 }, { active: 'yes' }])(
    'rejects %j',
    (input) => {
      expect(updateCategorySchema.safeParse(input).success).toBe(false);
    },
  );

  it.each([{ venueId: ID }, { id: ID }, { version: 3 }, { deletedAt: null }])(
    'refuses the server-controlled field %j',
    (extra) => {
      expect(createCategorySchema.safeParse({ name: { hr: 'Kava' }, ...extra }).success).toBe(
        false,
      );
      expect(updateCategorySchema.safeParse({ active: true, ...extra }).success).toBe(false);
    },
  );
});

describe('products', () => {
  const base = { categoryId: ID, name: { hr: 'Espresso' }, priceGross: 180 };

  it('needs a category, a name and a price; everything else is optional', () => {
    expect(createProductSchema.parse(base)).toEqual(base);
    for (const missing of ['categoryId', 'name', 'priceGross'] as const) {
      const { [missing]: _removed, ...rest } = base;
      expect(createProductSchema.safeParse(rest).success, missing).toBe(false);
    }
  });

  it('the price is an integer number of minor units, never a decimal or a string', () => {
    expect(createProductSchema.parse({ ...base, priceGross: 0 }).priceGross).toBe(0);
    expect(createProductSchema.parse({ ...base, priceGross: 100_000_000 }).priceGross).toBe(
      100_000_000,
    );
    for (const priceGross of [1.8, 1.5e2 + 0.1, '180', '1,80', -1, 100_000_001, null, Number.NaN]) {
      expect(
        createProductSchema.safeParse({ ...base, priceGross }).success,
        String(priceGross),
      ).toBe(false);
    }
  });

  it('accepts an image, a description, flags, an order and modifier groups', () => {
    const full = {
      ...base,
      description: { hr: 'Kratka kava' },
      imageId: OTHER_ID,
      active: false,
      available: false,
      sortOrder: 3,
      modifierGroupIds: [ID, OTHER_ID],
    };
    expect(createProductSchema.parse(full)).toEqual(full);
    expect(createProductSchema.parse({ ...base, imageId: null, description: null })).toMatchObject({
      imageId: null,
      description: null,
    });
  });

  it('modifier groups: no duplicates, at most 10, valid ids', () => {
    expect(createProductSchema.safeParse({ ...base, modifierGroupIds: [ID, ID] }).success).toBe(
      false,
    );
    expect(createProductSchema.safeParse({ ...base, modifierGroupIds: ['nope'] }).success).toBe(
      false,
    );
    const eleven = Array.from(
      { length: 11 },
      (_, index) => `0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b${String(index).padStart(2, '0')}`,
    );
    expect(createProductSchema.safeParse({ ...base, modifierGroupIds: eleven }).success).toBe(
      false,
    );
    expect(createProductSchema.parse({ ...base, modifierGroupIds: [] }).modifierGroupIds).toEqual(
      [],
    );
  });

  it('update accepts any single field, null clears the image or the description', () => {
    for (const input of [
      { priceGross: 200 },
      { available: false },
      { imageId: null },
      { description: null },
      { categoryId: OTHER_ID },
      { modifierGroupIds: [] },
    ]) {
      expect(updateProductSchema.parse(input)).toEqual(input);
    }
    expect(messages(updateProductSchema.safeParse({}))).toEqual(['nothing_to_update']);
    expect(updateProductSchema.safeParse({ name: null }).success).toBe(false);
    expect(updateProductSchema.safeParse({ priceGross: null }).success).toBe(false);
  });

  it.each([
    { currency: 'USD' },
    { venueId: ID },
    { version: 1 },
    { price: 1.8 },
    { imageUrl: 'x' },
  ])('refuses the unknown or server-controlled field %j', (extra) => {
    expect(createProductSchema.safeParse({ ...base, ...extra }).success).toBe(false);
    expect(updateProductSchema.safeParse({ available: true, ...extra }).success).toBe(false);
  });
});

describe('modifier groups', () => {
  it('defaults are left to the server; min must not exceed max', () => {
    expect(createModifierGroupSchema.parse({ name: { hr: 'Mlijeko' } })).toEqual({
      name: { hr: 'Mlijeko' },
    });
    expect(
      createModifierGroupSchema.parse({ name: { hr: 'Dodaci' }, minSelect: 1, maxSelect: 3 }),
    ).toMatchObject({ minSelect: 1, maxSelect: 3 });
    expect(
      messages(
        createModifierGroupSchema.safeParse({ name: { hr: 'X' }, minSelect: 2, maxSelect: 1 }),
      ),
    ).toEqual(['min_exceeds_max']);
    // min 2 against the default max of 1.
    expect(
      messages(createModifierGroupSchema.safeParse({ name: { hr: 'X' }, minSelect: 2 })),
    ).toEqual(['min_exceeds_max']);
  });

  it.each([
    { minSelect: -1 },
    { maxSelect: 0 },
    { maxSelect: 51 },
    { minSelect: 51 },
    { minSelect: 0.5 },
  ])('rejects %j', (input) => {
    expect(createModifierGroupSchema.safeParse({ name: { hr: 'X' }, ...input }).success).toBe(
      false,
    );
    expect(updateModifierGroupSchema.safeParse(input).success).toBe(false);
  });

  it('an update that sends both bounds is checked here; one bound alone is checked by the service', () => {
    expect(messages(updateModifierGroupSchema.safeParse({ minSelect: 3, maxSelect: 2 }))).toEqual([
      'min_exceeds_max',
    ]);
    expect(updateModifierGroupSchema.parse({ minSelect: 3 })).toEqual({ minSelect: 3 });
    expect(messages(updateModifierGroupSchema.safeParse({}))).toEqual(['nothing_to_update']);
  });
});

describe('modifiers', () => {
  it('needs a name; the price delta is a non-negative integer', () => {
    expect(createModifierSchema.parse({ name: { hr: 'Zobeno' } })).toEqual({
      name: { hr: 'Zobeno' },
    });
    expect(
      createModifierSchema.parse({ name: { hr: 'Zobeno' }, priceDeltaGross: 50 }),
    ).toMatchObject({
      priceDeltaGross: 50,
    });
    for (const priceDeltaGross of [-1, 0.5, '50', 100_000_001]) {
      expect(
        createModifierSchema.safeParse({ name: { hr: 'X' }, priceDeltaGross }).success,
        String(priceDeltaGross),
      ).toBe(false);
    }
  });

  it('update needs at least one field and refuses the group (a modifier never changes group)', () => {
    expect(updateModifierSchema.parse({ available: false })).toEqual({ available: false });
    expect(messages(updateModifierSchema.safeParse({}))).toEqual(['nothing_to_update']);
    expect(updateModifierSchema.safeParse({ groupId: ID }).success).toBe(false);
  });
});

describe('media upload', () => {
  it('accepts the three raster types up to 10 MiB', () => {
    for (const contentType of ['image/jpeg', 'image/png', 'image/webp']) {
      const upload = { contentType, sizeBytes: 1, rightsConfirmed: true };
      expect(createMediaUploadSchema.parse(upload)).toEqual(upload);
    }
    expect(
      createMediaUploadSchema.parse({
        contentType: 'image/png',
        sizeBytes: 10 * 1024 * 1024,
        rightsConfirmed: true,
      }).sizeBytes,
    ).toBe(10_485_760);
  });

  it.each([
    'image/svg+xml',
    'image/gif',
    'image/tiff',
    'image/heic',
    'text/html',
    'application/octet-stream',
    'IMAGE/PNG',
    'image/png; charset=utf-8',
    '',
  ])('refuses the content type %j', (contentType) => {
    expect(
      messages(
        createMediaUploadSchema.safeParse({ contentType, sizeBytes: 100, rightsConfirmed: true }),
      ),
    ).toEqual(['unsupported_image_type']);
  });

  it.each([0, -5, 10 * 1024 * 1024 + 1, 1.5, '100'])('refuses the size %j', (sizeBytes) => {
    const upload = { contentType: 'image/png', sizeBytes, rightsConfirmed: true };
    expect(createMediaUploadSchema.safeParse(upload).success).toBe(false);
  });

  it('refuses a picture whose right of use is not confirmed (A-218)', () => {
    const upload = { contentType: 'image/png', sizeBytes: 1 };
    for (const rights of [{}, { rightsConfirmed: false }, { rightsConfirmed: 'true' }]) {
      expect(messages(createMediaUploadSchema.safeParse({ ...upload, ...rights }))).toEqual([
        'rights_not_confirmed',
      ]);
    }
  });

  it('refuses a file name, a key or anything else chosen by the client', () => {
    for (const extra of [{ filename: 'a.png' }, { storageKey: 'x' }, { venueId: ID }]) {
      expect(
        createMediaUploadSchema.safeParse({
          contentType: 'image/png',
          sizeBytes: 1,
          rightsConfirmed: true,
          ...extra,
        }).success,
      ).toBe(false);
    }
  });
});
