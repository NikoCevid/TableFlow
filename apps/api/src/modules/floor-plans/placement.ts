import { FLOOR_PLAN_LIMITS, type FloorPlanDocument } from '@tableflow/validation';

type Element = FloorPlanDocument['elements'][number];
type TableElement = Extract<Element, { type: 'table' }>;

/** The editor's grid (centimetres): positions snap to it. */
const GRID = 10;
/** Room around a table for its chairs and to pass: no other table or fixture within it. */
export const CLEARANCE = 40;
/** The zone a table goes to when the room has no free place (A-212 B). */
export const NEW_TABLES_LABEL = 'Novi stolovi';
const LABEL_SIZE = { w: 160, h: 40 } as const;
/** At most this many candidate positions per side are tried (a 200 m plan stays fast). */
const MAX_STEPS = 150;

export interface NewTable {
  /** The real table. */
  readonly tableId: string;
  /** The new element's id. */
  readonly elementId: string;
  readonly capacity: number | null;
  /**
   * A table of the plan to stand beside and to look like (the one "Dodaj još
   * jedan" copied, or the last one of the same area). None: near the plan's
   * other tables, as an 80 cm square (a rectangle for more than 4 places).
   */
  readonly model: TableElement | undefined;
  /** Ids for the zone "Novi stolovi" and its label, when they are made. */
  readonly newId: () => string;
}

export interface Placed {
  readonly document: FloorPlanDocument;
  readonly element: TableElement;
  /** True when it went to the zone "Novi stolovi" (made or grown for it). */
  readonly inNewTablesZone: boolean;
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const snapUp = (value: number) => Math.ceil(value / GRID) * GRID;

/** The box an element covers on the plan, rotated (conservatively: its bounding box). */
function boundsOf(element: Element): Box {
  if (element.rotation % 180 === 0) return element;
  const radians = (element.rotation * Math.PI) / 180;
  const w = Math.abs(element.w * Math.cos(radians)) + Math.abs(element.h * Math.sin(radians));
  const h = Math.abs(element.w * Math.sin(radians)) + Math.abs(element.h * Math.cos(radians));
  const cx = element.x + element.w / 2;
  const cy = element.y + element.h / 2;
  return { x: cx - w / 2, y: cy - h / 2, w, h };
}

const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const inside = (inner: Box, outer: Box) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.w <= outer.x + outer.w &&
  inner.y + inner.h <= outer.y + outer.h;

const centre = (box: Box) => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });

/** Floors (zones) are walked on: a table may stand on one. Everything else is in the way. */
const blocking = (document: FloorPlanDocument) =>
  document.elements.filter((element) => element.type !== 'zone').map(boundsOf);

/**
 * The free position nearest to `anchor` inside `region`: on the grid, inside
 * the plan, and `CLEARANCE` away from every table and fixture. Null: none.
 */
function nearestFree(
  document: FloorPlanDocument,
  size: { readonly w: number; readonly h: number; readonly rotation: number },
  region: Box,
  anchor: { readonly x: number; readonly y: number },
): { x: number; y: number } | null {
  const obstacles = blocking(document);
  const plan: Box = { x: 0, y: 0, w: document.width, h: document.height };
  const probe = (x: number, y: number) =>
    boundsOf({
      id: '',
      type: 'pillar',
      x,
      y,
      w: size.w,
      h: size.h,
      rotation: size.rotation,
    });
  const step = Math.max(GRID, snapUp(Math.max(region.w, region.h) / MAX_STEPS));
  let best: { x: number; y: number; distance: number } | null = null;
  for (let y = snapUp(region.y); y + size.h <= region.y + region.h; y += step) {
    for (let x = snapUp(region.x); x + size.w <= region.x + region.w; x += step) {
      const box = probe(x, y);
      if (!inside(box, plan) || !inside(box, region)) continue;
      const room: Box = {
        x: box.x - CLEARANCE,
        y: box.y - CLEARANCE,
        w: box.w + 2 * CLEARANCE,
        h: box.h + 2 * CLEARANCE,
      };
      if (obstacles.some((obstacle) => overlaps(room, obstacle))) continue;
      const middle = centre(box);
      // A place in the same row reads as "beside it": rows count double; on a
      // tie, the next one stands to the right (the way numbers are read).
      const distance =
        Math.abs(middle.x - anchor.x) +
        2 * Math.abs(middle.y - anchor.y) +
        (middle.x < anchor.x ? 0.5 : 0);
      if (best === null || distance < best.distance) best = { x, y, distance };
    }
  }
  return best === null ? null : { x: best.x, y: best.y };
}

/** The zone "Novi stolovi": a zone with the label of that text inside it. */
function newTablesZone(document: FloorPlanDocument): Element | undefined {
  const labels = document.elements.filter(
    (element) => element.type === 'label' && element.text === NEW_TABLES_LABEL,
  );
  return document.elements.find(
    (element) =>
      element.type === 'zone' && labels.some((label) => inside(boundsOf(label), element)),
  );
}

/**
 * A new real table on a floor plan (A-212 B, 6): beside its model, or near the
 * other tables; if the room has no free place, in the zone "Novi stolovi" at
 * the bottom of the plan, which is made (or grown) for it and which the
 * platform moves like any zone. Null: the plan cannot take it (its element or
 * size limits).
 */
export function placeTable(document: FloorPlanDocument, table: NewTable): Placed | null {
  const model = table.model;
  const shape = model?.shape ?? ((table.capacity ?? 0) > 4 ? 'rectangle' : 'square');
  const size = {
    w: model?.w ?? (shape === 'rectangle' ? 160 : 80),
    h: model?.h ?? 80,
    rotation: model?.rotation ?? 0,
  };
  const element = (x: number, y: number): TableElement => ({
    id: table.elementId,
    type: 'table',
    shape,
    tableId: table.tableId,
    x,
    y,
    w: size.w,
    h: size.h,
    rotation: size.rotation,
  });
  const tables = document.elements.filter((other) => other.type === 'table');
  const anchor =
    model === undefined
      ? tables.length === 0
        ? { x: document.width / 2, y: document.height / 2 }
        : {
            x: tables.reduce((sum, other) => sum + centre(other).x, 0) / tables.length,
            y: tables.reduce((sum, other) => sum + centre(other).y, 0) / tables.length,
          }
      : centre(model);

  if (document.elements.length + 1 > FLOOR_PLAN_LIMITS.elements) return null;

  // 1. In the room, outside the zone kept for new tables.
  const zone = newTablesZone(document);
  const room: Box = { x: 0, y: 0, w: document.width, h: zone?.y ?? document.height };
  const spot = nearestFree(document, size, room, anchor);
  if (spot !== null) {
    const placed = element(spot.x, spot.y);
    return {
      document: { ...document, elements: [...document.elements, placed] },
      element: placed,
      inNewTablesZone: false,
    };
  }

  // 2. In the zone "Novi stolovi", from its left.
  if (zone !== undefined) {
    const inZone = nearestFree(document, size, zone, { x: zone.x, y: zone.y });
    if (inZone !== null) {
      const placed = element(inZone.x, inZone.y);
      return {
        document: { ...document, elements: [...document.elements, placed] },
        element: placed,
        inNewTablesZone: true,
      };
    }
  }

  // 3. The zone made, or grown by a row, at the bottom of the plan.
  const row = snapUp(size.h + 2 * CLEARANCE);
  const atBottom = zone !== undefined && zone.y + zone.h === document.height;
  const grownHeight = document.height + (atBottom ? row : snapUp(LABEL_SIZE.h + GRID) + row);
  if (grownHeight > FLOOR_PLAN_LIMITS.canvas.max) return null;
  let elements: Element[];
  let strip: Box;
  if (atBottom) {
    strip = { x: zone.x, y: zone.y, w: zone.w, h: zone.h + row };
    elements = document.elements.map((other) =>
      other.id === zone.id ? { ...other, ...strip } : other,
    );
  } else {
    if (document.elements.length + 3 > FLOOR_PLAN_LIMITS.elements) return null;
    strip = { x: 0, y: document.height, w: document.width, h: grownHeight - document.height };
    const zoneElement: Element = {
      id: table.newId(),
      type: 'zone',
      material: 'tile',
      rotation: 0,
      ...strip,
    };
    const label: Element = {
      id: table.newId(),
      type: 'label',
      text: NEW_TABLES_LABEL,
      rotation: 0,
      x: GRID,
      y: strip.y + GRID / 2,
      w: Math.min(LABEL_SIZE.w, document.width - GRID),
      h: LABEL_SIZE.h,
    };
    // Floors under everything else: the zone first.
    elements = [zoneElement, ...document.elements, label];
  }
  const grown: FloorPlanDocument = { ...document, height: grownHeight, elements };
  const inStrip = nearestFree(grown, size, strip, { x: strip.x, y: strip.y + strip.h });
  if (inStrip === null) return null;
  const placed = element(inStrip.x, inStrip.y);
  return {
    document: { ...grown, elements: [...grown.elements, placed] },
    element: placed,
    inNewTablesZone: true,
  };
}

/** The document without a table's element (a deleted table). Unchanged: undefined. */
export function withoutTable(
  document: FloorPlanDocument,
  tableId: string,
): FloorPlanDocument | undefined {
  const elements = document.elements.filter(
    (element) => element.type !== 'table' || element.tableId !== tableId,
  );
  return elements.length === document.elements.length ? undefined : { ...document, elements };
}
