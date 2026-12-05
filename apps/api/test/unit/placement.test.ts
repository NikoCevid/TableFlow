import { uuidv7 } from '@tableflow/shared';
import { type FloorPlanDocument, floorPlanDocumentSchema } from '@tableflow/validation';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CLEARANCE,
  NEW_TABLES_LABEL,
  type NewTable,
  placeTable,
  withoutTable,
} from '../../src/modules/floor-plans/placement.ts';

type Element = FloorPlanDocument['elements'][number];
type TableElement = Extract<Element, { type: 'table' }>;

const table = (x: number, y: number, extra: Partial<TableElement> = {}): TableElement => ({
  id: uuidv7(),
  type: 'table',
  shape: 'square',
  tableId: uuidv7(),
  x,
  y,
  w: 80,
  h: 80,
  rotation: 0,
  ...extra,
});

const doc = (elements: Element[], width = 1200, height = 800): FloorPlanDocument => ({
  schemaVersion: 1,
  width,
  height,
  elements,
});

const newTable = (extra: Partial<NewTable> = {}): NewTable => ({
  tableId: uuidv7(),
  elementId: uuidv7(),
  capacity: null,
  model: undefined,
  newId: uuidv7,
  ...extra,
});

/** No two non-zone elements closer than CLEARANCE to the new one, and the document is valid. */
function expectSound(document: FloorPlanDocument, placed: TableElement) {
  expect(floorPlanDocumentSchema.safeParse(document).success).toBe(true);
  for (const other of document.elements) {
    if (other.id === placed.id || other.type === 'zone') continue;
    const apart =
      placed.x + placed.w + CLEARANCE <= other.x ||
      other.x + other.w + CLEARANCE <= placed.x ||
      placed.y + placed.h + CLEARANCE <= other.y ||
      other.y + other.h + CLEARANCE <= placed.y;
    expect(apart, `${other.type} ${other.id}`).toBe(true);
  }
  expect(placed.x % 10).toBe(0);
  expect(placed.y % 10).toBe(0);
}

describe('placeTable (A-212 B)', () => {
  it('stands beside its model, in the same row, looking like it', () => {
    const model = table(200, 300, { shape: 'round', w: 90, h: 90 });
    const result = placeTable(doc([model]), newTable({ model, capacity: 2 }));
    expect(result).not.toBeNull();
    const placed = result?.element;
    expect(placed).toMatchObject({ shape: 'round', w: 90, h: 90, y: 300 });
    // Right beside it: the model's width plus the room for chairs.
    expect(placed?.x).toBe(200 + 90 + CLEARANCE);
    expect(result?.inNewTablesZone).toBe(false);
    if (result !== null) expectSound(result.document, result.element);
  });

  it('without a model: near the other tables; an 80 cm square, a rectangle for more than 4', () => {
    const tables = [table(100, 100), table(300, 100)];
    const small = placeTable(doc(tables), newTable({ capacity: 4 }));
    expect(small?.element).toMatchObject({ shape: 'square', w: 80, h: 80 });
    expect(Math.abs((small?.element.y ?? 0) - 100)).toBeLessThanOrEqual(130);
    const large = placeTable(doc(tables), newTable({ capacity: 6 }));
    expect(large?.element).toMatchObject({ shape: 'rectangle', w: 160, h: 80 });
  });

  it('an empty plan: its middle', () => {
    const placed = placeTable(doc([]), newTable())?.element;
    expect(placed).toMatchObject({ x: 560, y: 360 });
  });

  it('never on a wall, the bar or another table; a floor (zone) is fine', () => {
    const elements: Element[] = [
      { id: uuidv7(), type: 'zone', material: 'wood', x: 0, y: 0, w: 1200, h: 800, rotation: 0 },
      { id: uuidv7(), type: 'bar', x: 400, y: 300, w: 300, h: 70, rotation: 0 },
      { id: uuidv7(), type: 'wall', x: 0, y: 500, w: 1200, h: 20, rotation: 0 },
      table(500, 200),
    ];
    const model = elements[3] as TableElement;
    const result = placeTable(doc(elements), newTable({ model }));
    expect(result).not.toBeNull();
    if (result !== null) expectSound(result.document, result.element);
  });

  it('a full room: the zone "Novi stolovi" is made once at the bottom, then filled, then grown', () => {
    // A small room with one table: no other table fits.
    let document = doc([table(10, 10)], 200, 200);
    const placedIds: string[] = [];
    for (let n = 0; n < 6; n += 1) {
      const result = placeTable(document, newTable());
      expect(result, `table ${String(n)}`).not.toBeNull();
      if (result === null) return;
      expect(result.inNewTablesZone).toBe(true);
      expectSound(result.document, result.element);
      document = result.document;
      placedIds.push(result.element.id);
    }
    const zones = document.elements.filter((element) => element.type === 'zone');
    const labels = document.elements.filter(
      (element) => element.type === 'label' && element.text === NEW_TABLES_LABEL,
    );
    expect(zones).toHaveLength(1);
    expect(labels).toHaveLength(1);
    // The zone is a floor under everything: drawn first. It reaches the bottom.
    expect(document.elements[0]?.type).toBe('zone');
    const zone = zones[0];
    expect((zone?.y ?? 0) + (zone?.h ?? 0)).toBe(document.height);
    expect(document.height).toBeGreaterThan(200);
    // Every new table is inside it.
    for (const id of placedIds) {
      const placed = document.elements.find((element) => element.id === id);
      expect((placed?.y ?? 0) >= (zone?.y ?? 0)).toBe(true);
    }
  });

  it('a plan at its element limit takes no more', () => {
    const many = Array.from({ length: 400 }, (_, n) =>
      table((n % 20) * 50, Math.floor(n / 20) * 50, { w: 10, h: 10 }),
    );
    expect(placeTable(doc(many, 20_000, 20_000), newTable())).toBeNull();
  });

  it('property: wherever it lands, the document is valid and nothing is crowded', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            x: fc.integer({ min: 0, max: 110 }),
            y: fc.integer({ min: 0, max: 70 }),
            rotation: fc.constantFrom(0, 45, 90),
          }),
          { maxLength: 12 },
        ),
        fc.integer({ min: 0, max: 8 }),
        (spots, capacity) => {
          const elements = spots.map((spot) => table(spot.x * 10, spot.y * 10, spot));
          const result = placeTable(doc(elements), newTable({ capacity }));
          expect(result).not.toBeNull();
          if (result !== null) expectSound(result.document, result.element);
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe('withoutTable', () => {
  it("removes the table's element, and says when there was none", () => {
    const kept = table(0, 0);
    const gone = table(200, 0);
    expect(withoutTable(doc([kept, gone]), gone.tableId)?.elements).toEqual([kept]);
    expect(withoutTable(doc([kept]), gone.tableId)).toBeUndefined();
  });
});
