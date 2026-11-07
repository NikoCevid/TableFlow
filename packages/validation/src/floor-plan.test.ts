import { describe, expect, it } from 'vitest';
import {
  EMPTY_FLOOR_PLAN_DOCUMENT,
  FLOOR_PLAN_LIMITS,
  FLOOR_PLAN_PLAIN_ELEMENTS,
  createFloorPlanSchema,
  floorPlanDocumentSchema,
  updateFloorPlanSchema,
} from './floor-plan.ts';

const id = (n: number) => `0192f000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const place = { x: 100, y: 100, w: 80, h: 80, rotation: 0 };
const table = (n: number, extra: object = {}) => ({
  ...place,
  id: id(n),
  type: 'table',
  shape: 'round',
  tableId: id(1000 + n),
  ...extra,
});
const withElements = (...elements: unknown[]) => ({ ...EMPTY_FLOOR_PLAN_DOCUMENT, elements });
const parses = (document: unknown) => floorPlanDocumentSchema.safeParse(document).success;
const messages = (document: unknown) => {
  const result = floorPlanDocumentSchema.safeParse(document);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
};

describe('the floor plan document', () => {
  it('accepts every element type', () => {
    expect(
      parses(
        withElements(
          table(1),
          table(2, { shape: 'square' }),
          table(3, { shape: 'rectangle', w: 160 }),
          { ...place, id: id(4), type: 'zone', material: 'carpet' },
          { ...place, id: id(5), type: 'label', text: 'Šank' },
          ...FLOOR_PLAN_PLAIN_ELEMENTS.map((type, index) => ({
            ...place,
            id: id(10 + index),
            type,
          })),
        ),
      ),
    ).toBe(true);
    expect(parses(EMPTY_FLOOR_PLAN_DOCUMENT)).toBe(true);
  });

  it.each([
    ['an unknown type', { ...place, id: id(1), type: 'sofa' }],
    ['an unknown field', table(1, { color: 'red' })],
    ['an unknown material', { ...place, id: id(1), type: 'zone', material: 'marble' }],
    ['an unknown shape', table(1, { shape: 'triangle' })],
    ['a fractional coordinate', table(1, { x: 1.5 })],
    ['a negative coordinate', table(1, { x: -1 })],
    ['a size too small', table(1, { w: 5, h: 5 })],
    ['a size too large', table(1, { w: 20_001, h: 20_001 })],
    ['a rotation out of range', table(1, { rotation: 360 })],
    ['a table id that is no id', table(1, { tableId: 'x' })],
    ['a round table that is not round', table(1, { w: 90 })],
    ['a label with markup', { ...place, id: id(1), type: 'label', text: '<b>Šank</b>' }],
    ['an empty label', { ...place, id: id(1), type: 'label', text: '  ' }],
    ['a label with a control character', { ...place, id: id(1), type: 'label', text: 'a\u0007b' }],
    ['a label too long', { ...place, id: id(1), type: 'label', text: 'x'.repeat(61) }],
    ['an element outside the plan', table(1, { x: 1950 })],
  ])('refuses %s', (_name, element) => {
    expect(parses(withElements(element))).toBe(false);
  });

  it('refuses a canvas out of range, another schema version and unknown fields', () => {
    expect(parses({ ...EMPTY_FLOOR_PLAN_DOCUMENT, width: 50 })).toBe(false);
    expect(parses({ ...EMPTY_FLOOR_PLAN_DOCUMENT, height: 20_001 })).toBe(false);
    expect(parses({ ...EMPTY_FLOOR_PLAN_DOCUMENT, schemaVersion: 2 })).toBe(false);
    expect(parses({ ...EMPTY_FLOOR_PLAN_DOCUMENT, theme: 'dark' })).toBe(false);
  });

  it('refuses the same element or the same table twice', () => {
    expect(messages(withElements(table(1), { ...table(2), id: id(1) }))).toContain('duplicate');
    expect(messages(withElements(table(1), { ...table(2), tableId: id(1001) }))).toContain(
      'duplicate',
    );
  });

  it('has a maximum number of elements, which fits the body limit of the API', () => {
    const many = (count: number) =>
      withElements(
        ...Array.from({ length: count }, (_, n) => ({ ...place, id: id(n), type: 'plant' })),
      );
    expect(parses(many(FLOOR_PLAN_LIMITS.elements))).toBe(true);
    expect(messages(many(FLOOR_PLAN_LIMITS.elements + 1))).toContain('too_many_elements');

    const tables = withElements(
      ...Array.from({ length: FLOOR_PLAN_LIMITS.elements }, (_, n) => table(n)),
    );
    expect(parses(tables)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(tables))).toBeLessThan(100 * 1024);
  });
});

describe('a floor plan', () => {
  it('has a name of bounded length and a sort order', () => {
    expect(createFloorPlanSchema.safeParse({ name: 'Terasa' }).success).toBe(true);
    expect(createFloorPlanSchema.safeParse({ name: 'x'.repeat(81) }).success).toBe(false);
    expect(createFloorPlanSchema.safeParse({ name: 'Terasa', sortOrder: -1 }).success).toBe(false);
    expect(createFloorPlanSchema.safeParse({ name: 'Terasa', state: 'LOCKED' }).success).toBe(
      false,
    );
  });

  it('an update changes something', () => {
    expect(updateFloorPlanSchema.safeParse({ sortOrder: 2 }).success).toBe(true);
    expect(updateFloorPlanSchema.safeParse({}).success).toBe(false);
  });
});
