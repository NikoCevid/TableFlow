import type { FloorPlanDocument, FloorPlanElement } from '@tableflow/validation';

export type { FloorPlanDocument, FloorPlanElement };

/** What the palette offers. A table is placed only once it has a real table behind it. */
export const PALETTE = [
  'table_round',
  'table_square',
  'table_rectangle',
  'zone_wood',
  'zone_tile',
  'zone_terrace',
  'zone_carpet',
  'wall',
  'door',
  'window',
  'bar',
  'bar_stool',
  'wc',
  'kitchen',
  'plant',
  'pillar',
  'label',
] as const;
export type PaletteKind = (typeof PALETTE)[number];

export const isTableKind = (kind: PaletteKind): kind is `table_${string}` & PaletteKind =>
  kind.startsWith('table_');

/** Sizes in centimetres, as they stand in a real café. */
const SIZE: Readonly<Record<PaletteKind, readonly [number, number]>> = {
  table_round: [80, 80],
  table_square: [80, 80],
  table_rectangle: [160, 80],
  zone_wood: [400, 300],
  zone_tile: [400, 300],
  zone_terrace: [400, 300],
  zone_carpet: [300, 200],
  wall: [300, 20],
  door: [90, 90],
  window: [120, 20],
  bar: [300, 70],
  bar_stool: [40, 40],
  wc: [200, 200],
  kitchen: [300, 250],
  plant: [60, 60],
  pillar: [40, 40],
  label: [160, 40],
};

/** Grid of the editor, in centimetres: positions and sizes snap to it. */
export const GRID = 10;
/** Rotation snaps to this many degrees. */
export const ROTATION_STEP = 15;

/**
 * A new element of `kind`, centred on `at` (plan coordinates, snapped) and kept
 * inside the plan. A table needs the id of its real table.
 */
export function createElement(
  kind: PaletteKind,
  id: string,
  at: { readonly x: number; readonly y: number },
  plan: Pick<FloorPlanDocument, 'width' | 'height'>,
  extra: { readonly tableId?: string; readonly text?: string } = {},
): FloorPlanElement {
  const [w, h] = SIZE[kind];
  const x = clamp(snap(at.x - w / 2), 0, plan.width - w);
  const y = clamp(snap(at.y - h / 2), 0, plan.height - h);
  const base = { id, x, y, w, h, rotation: 0 };
  switch (kind) {
    case 'table_round':
    case 'table_square':
    case 'table_rectangle':
      return {
        ...base,
        type: 'table',
        shape: kind === 'table_round' ? 'round' : kind === 'table_square' ? 'square' : 'rectangle',
        tableId: extra.tableId ?? '',
      };
    case 'zone_wood':
    case 'zone_tile':
    case 'zone_terrace':
    case 'zone_carpet':
      return {
        ...base,
        type: 'zone',
        material:
          kind === 'zone_wood'
            ? 'wood'
            : kind === 'zone_tile'
              ? 'tile'
              : kind === 'zone_terrace'
                ? 'terrace'
                : 'carpet',
      };
    case 'label':
      return { ...base, type: 'label', text: extra.text ?? 'Oznaka' };
    case 'wall':
    case 'door':
    case 'window':
    case 'bar':
    case 'bar_stool':
    case 'wc':
    case 'kitchen':
    case 'plant':
    case 'pillar':
      return { ...base, type: kind };
  }
}

/** Floors go under everything else: a new zone is drawn first, anything else last. */
export function insertionIndex(document: FloorPlanDocument, element: FloorPlanElement): number {
  if (element.type !== 'zone') return document.elements.length;
  const firstNonZone = document.elements.findIndex((other) => other.type !== 'zone');
  return firstNonZone === -1 ? document.elements.length : firstNonZone;
}

export function snap(value: number, step = GRID): number {
  return Math.round(value / step) * step;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** Places for chairs around a table, in the table's own coordinates (0..w, 0..h). */
export interface Seat {
  readonly x: number;
  readonly y: number;
  /** Degrees: the chair faces the table. */
  readonly rotation: number;
}

/** Without a known number of places, what such a table usually has. */
export function defaultSeats(shape: 'round' | 'square' | 'rectangle'): number {
  return shape === 'rectangle' ? 6 : 4;
}

/**
 * The chairs of a table: around a round one, along the sides of a square one,
 * along the long sides of a rectangle (the short sides only beyond that). At most
 * 16 are drawn: a larger number is shown as a number, not as a crowd of chairs.
 */
export function seats(
  shape: 'round' | 'square' | 'rectangle',
  capacity: number | null,
  w: number,
  h: number,
): readonly Seat[] {
  const count = Math.min(Math.max(capacity ?? defaultSeats(shape), 0), 16);
  if (count === 0) return [];
  const gap = 14;
  if (shape === 'round') {
    const rx = w / 2 + gap;
    const ry = h / 2 + gap;
    return Array.from({ length: count }, (_, n) => {
      const angle = (n / count) * 2 * Math.PI - Math.PI / 2;
      return {
        x: w / 2 + rx * Math.cos(angle),
        y: h / 2 + ry * Math.sin(angle),
        rotation: (angle * 180) / Math.PI + 90,
      };
    });
  }
  // Sides in order: top, bottom, left, right. A long table seats its ends only
  // from 8 places on.
  const ends = shape === 'rectangle' && count >= 8 ? 2 : 0;
  const perSide =
    shape === 'square'
      ? spread(count, 4)
      : [Math.ceil((count - ends) / 2), Math.floor((count - ends) / 2), ends / 2, ends / 2];
  const out: Seat[] = [];
  const along = (n: number, length: number) =>
    Array.from({ length: n }, (_, i) => ((i + 1) * length) / (n + 1));
  for (const x of along(perSide[0] ?? 0, w)) out.push({ x, y: -gap, rotation: 0 });
  for (const x of along(perSide[1] ?? 0, w)) out.push({ x, y: h + gap, rotation: 180 });
  for (const y of along(perSide[2] ?? 0, h)) out.push({ x: -gap, y, rotation: 270 });
  for (const y of along(perSide[3] ?? 0, h)) out.push({ x: w + gap, y, rotation: 90 });
  return out;
}

/** `count` over `sides` as evenly as possible, the first sides first. */
function spread(count: number, sides: number): number[] {
  return Array.from(
    { length: sides },
    (_, side) => Math.floor(count / sides) + (side < count % sides ? 1 : 0),
  );
}

/** The table numbers of a venue: the next free one, for a new table. */
export function nextTableNumber(numbers: readonly string[]): string {
  const used = new Set(numbers);
  const highest = numbers.reduce((max, number) => {
    const value = /^\d+$/.test(number) ? Number(number) : 0;
    return Math.max(max, value);
  }, 0);
  let candidate = highest + 1;
  while (used.has(String(candidate))) candidate += 1;
  return String(candidate);
}
