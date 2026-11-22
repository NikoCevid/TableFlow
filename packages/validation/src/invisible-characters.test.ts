import { describe, expect, it } from 'vitest';
import {
  createCatalogCategorySchema,
  createCatalogItemSchema,
  rightsNoteSchema,
} from './catalog.ts';
import { createFloorPlanSchema } from './floor-plan.ts';
import {
  createCategorySchema,
  createModifierGroupSchema,
  createModifierSchema,
  createProductSchema,
  updateProductSchema,
} from './menu.ts';
import { createOrderSchema, transitionOrderSchema } from './order.ts';
import {
  INVISIBLE_FORMATTING_CHARACTER,
  cancelReasonSchema,
  guestNoteSchema,
  multiLineText,
  singleLineText,
} from './primitives.ts';
import { createTableSchema, updateTableSchema } from './table.ts';
import { venueSettingsSchema } from './venue.ts';

/**
 * A-201 (3): bidi controls and invisible formatting characters are refused as
 * `invisible_characters` (the API answers VALIDATION_FAILED) in every note and
 * in every name and description a venue writes. Characters are built from
 * code points so that this file itself carries none of them.
 */

const ch = (codePoint: number) => String.fromCodePoint(codePoint);
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

/** The exact list (primitives.ts documents each). */
const REFUSED = [
  0x061c,
  0x200b,
  0x200e,
  0x200f,
  ...range(0x202a, 0x202e),
  ...range(0x2060, 0x2064),
  ...range(0x2066, 0x2069),
  ...range(0x206a, 0x206f),
  0xfeff,
  ...range(0xfff9, 0xfffb),
];

/** Kept on purpose: emoji sequences, scripts that need joiners, flags, soft hyphen. */
const ALLOWED = [0x200c, 0x200d, 0xfe0f, 0xe0067, 0x00ad, 0x2065];

const hex = (codePoint: number) => `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;

const messages = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.success ? [] : (result.error?.issues.map((issue) => issue.message) ?? []);

describe('invisible formatting characters', () => {
  it.each(REFUSED.map((codePoint) => [hex(codePoint), codePoint]))(
    '%s is refused in single- and multi-line text, even in the middle',
    (_name, codePoint) => {
      const text = `Kava${ch(codePoint)} s mlijekom`;
      expect(INVISIBLE_FORMATTING_CHARACTER.test(text)).toBe(true);
      expect(messages(singleLineText(1, 100).safeParse(text))).toContain('invisible_characters');
      expect(messages(multiLineText(1, 100).safeParse(`a\n${text}`))).toContain(
        'invisible_characters',
      );
    },
  );

  it.each(ALLOWED.map((codePoint) => [hex(codePoint), codePoint]))(
    '%s is allowed',
    (_name, codePoint) => {
      expect(singleLineText(1, 100).safeParse(`Ka${ch(codePoint)}va`).success).toBe(true);
    },
  );

  it('an emoji family (joined by U+200D) and a flag are plain text', () => {
    const family = [0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467].map(ch).join('');
    expect(guestNoteSchema.safeParse(`Za nas ${family} hvala`).success).toBe(true);
  });

  it('the classic "reversed text" trick is refused in a guest note', () => {
    const note = `bez leda ${ch(0x202e)}ecnatropmi${ch(0x202c)}`;
    expect(messages(guestNoteSchema.safeParse(note))).toContain('invisible_characters');
    expect(
      messages(
        createOrderSchema.safeParse({
          items: [{ productId: '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07', quantity: 1 }],
          guestNote: note,
          expectedTotal: 0,
        }),
      ),
    ).toContain('invisible_characters');
  });

  const RLO = ch(0x202e);
  const ID = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';
  const bad = `Kava ${RLO}x`;

  it.each([
    ['a cancellation text', cancelReasonSchema, bad],
    [
      'a cancellation text in a transition',
      transitionOrderSchema,
      { to: 'CANCELLED', reason: bad },
    ],
    ['a category name', createCategorySchema, { name: { hr: bad } }],
    [
      'a category name in another language',
      createCategorySchema,
      { name: { hr: 'Kava', en: bad } },
    ],
    ['a product name', createProductSchema, { categoryId: ID, name: { hr: bad }, priceGross: 100 }],
    [
      'a product description',
      createProductSchema,
      { categoryId: ID, name: { hr: 'Kava' }, priceGross: 100, description: { hr: bad } },
    ],
    ['a product description edit', updateProductSchema, { description: { hr: `a\n${bad}` } }],
    ['a modifier group name', createModifierGroupSchema, { name: { hr: bad } }],
    ['a modifier name', createModifierSchema, { name: { hr: bad } }],
    ['a table number', createTableSchema, { number: bad }],
    ['a table name', createTableSchema, { number: '7', name: bad }],
    ['a table area', updateTableSchema, { area: bad }],
    ['a catalogue category', createCatalogCategorySchema, { id: ID, name: { hr: bad } }],
    [
      'a catalogue item name',
      createCatalogItemSchema,
      { id: ID, categoryId: ID, name: { hr: bad } },
    ],
    [
      'a catalogue item description',
      createCatalogItemSchema,
      { id: ID, categoryId: ID, name: { hr: 'Hidra' }, description: { hr: bad } },
    ],
    ['an image rights note', rightsNoteSchema, `Vlastita fotografija ${RLO}`],
    ['a floor plan name', createFloorPlanSchema, { name: bad }],
    ['a venue name', venueSettingsSchema, { name: bad }],
  ] as const)('refuses one in %s', (_name, schema, value) => {
    expect(messages(schema.safeParse(value))).toContain('invisible_characters');
  });
});
