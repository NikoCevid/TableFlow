import { floorPlanDocumentSchema } from '@tableflow/validation';
import { describe, expect, it } from 'vitest';
import {
  type FloorPlanDocument,
  type FloorPlanElement,
  PALETTE,
  createElement,
  insertionIndex,
  nextTableNumber,
  seats,
} from './elements.ts';
import {
  HISTORY_LIMIT,
  editorReducer,
  initialEditorState,
  placedTableIds,
} from './editor-state.ts';
import {
  type Viewport,
  fit,
  moved,
  pinch,
  resized,
  rotated,
  rotatedBy,
  sized,
  toPlan,
  zoomAt,
} from './geometry.ts';

const id = (n: number) => `0192f000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const PLAN: FloorPlanDocument = { schemaVersion: 1, width: 2000, height: 1200, elements: [] };
const table = (overrides: Partial<FloorPlanElement> = {}) =>
  ({
    id: id(1),
    type: 'table',
    shape: 'rectangle',
    tableId: id(100),
    x: 100,
    y: 100,
    w: 160,
    h: 80,
    rotation: 0,
    ...overrides,
  }) as FloorPlanElement;
const close = (a: number, b: number) => Math.abs(a - b) < 1e-6;

describe('new elements', () => {
  it('every palette item makes an element the server accepts', () => {
    const elements = PALETTE.map((kind, n) =>
      createElement(kind, id(n + 1), { x: 1000, y: 600 }, PLAN, {
        tableId: id(1000 + n),
        text: 'Šank',
      }),
    );
    expect(floorPlanDocumentSchema.safeParse({ ...PLAN, elements }).success).toBe(true);
  });

  it('lands centred on the point, on the grid, and inside the plan near an edge', () => {
    const plant = createElement('plant', id(1), { x: 1003, y: 607 }, PLAN);
    expect(plant).toMatchObject({ x: 970, y: 580, w: 60, h: 60 });
    const corner = createElement('kitchen', id(2), { x: 1990, y: 5 }, PLAN);
    expect(corner.x + corner.w).toBeLessThanOrEqual(PLAN.width);
    expect(corner.y).toBe(0);
  });

  it('floors go under everything, the rest on top', () => {
    const document = { ...PLAN, elements: [table(), table({ id: id(2) })] };
    expect(insertionIndex(document, createElement('zone_wood', id(3), { x: 0, y: 0 }, PLAN))).toBe(
      0,
    );
    expect(insertionIndex(document, createElement('plant', id(4), { x: 0, y: 0 }, PLAN))).toBe(2);
  });

  it('the next table number is the next free one', () => {
    expect(nextTableNumber([])).toBe('1');
    expect(nextTableNumber(['1', '2', 'T1', '7'])).toBe('8');
    expect(nextTableNumber(['Šank'])).toBe('1');
  });
});

describe('chairs', () => {
  it('follow the places of the table', () => {
    expect(seats('round', 4, 80, 80)).toHaveLength(4);
    expect(seats('square', 2, 80, 80)).toHaveLength(2);
    expect(seats('rectangle', 6, 160, 80)).toHaveLength(6);
    expect(seats('rectangle', 0, 160, 80)).toEqual([]);
    // Without a number: the usual one for the shape.
    expect(seats('round', null, 80, 80)).toHaveLength(4);
    expect(seats('rectangle', null, 160, 80)).toHaveLength(6);
    // A huge table is not a crowd of chairs.
    expect(seats('round', 200, 80, 80)).toHaveLength(16);
  });

  it('a long table seats its long sides first, its ends from eight on', () => {
    const six = seats('rectangle', 6, 160, 80);
    expect(six.every((seat) => seat.y < 0 || seat.y > 80)).toBe(true);
    const eight = seats('rectangle', 8, 160, 80);
    expect(eight.filter((seat) => seat.x < 0 || seat.x > 160)).toHaveLength(2);
  });

  it('a round table has them all around, facing it', () => {
    for (const seat of seats('round', 6, 80, 80)) {
      expect(Math.hypot(seat.x - 40, seat.y - 40)).toBeGreaterThan(40);
    }
  });
});

describe('moving, resizing, rotating', () => {
  it('a move is on the grid and stays inside the plan', () => {
    expect(moved(table(), { x: 13, y: -4 }, PLAN)).toMatchObject({ x: 110, y: 100 });
    expect(moved(table(), { x: -500, y: 5000 }, PLAN)).toMatchObject({ x: 0, y: 1120 });
  });

  it('resizing by the corner keeps the opposite corner where it is', () => {
    const bigger = resized(table(), { x: 300, y: 220 }, PLAN);
    expect(bigger).toMatchObject({ x: 100, y: 100, w: 200, h: 120 });
    // Never smaller than one grid step.
    expect(resized(table(), { x: 0, y: 0 }, PLAN)).toMatchObject({ w: 10, h: 10 });
  });

  it('a rotated element resizes along its own sides, its fixed corner stays', () => {
    const turned = table({ rotation: 90 });
    const corner = (e: FloorPlanElement) => {
      const cx = e.x + e.w / 2;
      const cy = e.y + e.h / 2;
      const r = (e.rotation * Math.PI) / 180;
      const [dx, dy] = [-e.w / 2, -e.h / 2];
      return {
        x: cx + dx * Math.cos(r) - dy * Math.sin(r),
        y: cy + dx * Math.sin(r) + dy * Math.cos(r),
      };
    };
    const before = corner(turned);
    const after = resized(turned, { x: before.x - 100, y: before.y + 200 }, PLAN);
    expect(after.w).toBe(200);
    expect(after.h).toBe(100);
    const fixed = corner(after);
    expect(Math.abs(fixed.x - before.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(fixed.y - before.y)).toBeLessThanOrEqual(1);
  });

  it('round and square tables stay as wide as high', () => {
    const round = table({ shape: 'round', w: 80, h: 80 });
    const result = resized(round, { x: 260, y: 190 }, PLAN);
    expect(result.w).toBe(result.h);
    expect(sized(round, { w: 120, h: 80 }, PLAN)).toMatchObject({ w: 120, h: 120 });
  });

  it('rotation follows the handle in steps of 15°, from 0 to 359', () => {
    const t = table(); // centre 180, 140
    expect(rotated(t, { x: 180, y: 0 }).rotation).toBe(0);
    expect(rotated(t, { x: 400, y: 140 }).rotation).toBe(90);
    expect(rotated(t, { x: 0, y: 140 }).rotation).toBe(270);
    expect(rotated(t, { x: 300, y: 20 }).rotation).toBe(45);
    expect(rotatedBy(table({ rotation: 350 }), 15).rotation).toBe(5);
    expect(rotatedBy(table({ rotation: 0 }), -15).rotation).toBe(345);
  });

  it('typed sizes snap and stay inside the plan', () => {
    expect(sized(table(), { w: 163, h: 4 }, PLAN)).toMatchObject({ w: 160, h: 10 });
    expect(sized(table({ x: 1900 }), { w: 400, h: 80 }, PLAN)).toMatchObject({ x: 1600, w: 400 });
  });
});

describe('the viewport', () => {
  const view: Viewport = { scale: 0.5, x: 10, y: 20 };

  it('converts screen to plan', () => {
    expect(toPlan(view, { x: 110, y: 120 })).toEqual({ x: 200, y: 200 });
  });

  it('fits the plan on the screen, centred', () => {
    const fitted = fit(PLAN, { width: 1048, height: 648 });
    expect(fitted.scale).toBeCloseTo(0.5, 5);
    expect(fitted.x).toBeCloseTo(24, 5);
    expect(fitted.y).toBeCloseTo(24, 5);
  });

  it('a wheel zoom keeps the point under the cursor', () => {
    const cursor = { x: 300, y: 200 };
    const before = toPlan(view, cursor);
    const after = toPlan(zoomAt(view, 2, cursor), cursor);
    expect(close(before.x, after.x) && close(before.y, after.y)).toBe(true);
    expect(zoomAt(view, 1000, cursor).scale).toBe(4);
  });

  it('a pinch scales with the fingers and keeps what was between them under them', () => {
    const start = { viewport: view, a: { x: 100, y: 100 }, b: { x: 200, y: 100 } };
    const under = toPlan(view, { x: 150, y: 100 });
    const now = pinch(start, { x: 50, y: 300 }, { x: 250, y: 300 });
    expect(now.scale).toBeCloseTo(1, 5);
    const after = toPlan(now, { x: 150, y: 300 });
    expect(close(after.x, under.x) && close(after.y, under.y)).toBe(true);
  });
});

describe('the editor state', () => {
  const start = () => initialEditorState({ ...PLAN, elements: [table()] });

  it('every change is one step back and forth', () => {
    let state = start();
    state = editorReducer(state, { type: 'move', id: id(1), dx: 50, dy: 0 });
    state = editorReducer(state, { type: 'move', id: id(1), dx: 50, dy: 0 });
    expect(state.document.elements[0]?.x).toBe(200);
    state = editorReducer(state, { type: 'undo' });
    expect(state.document.elements[0]?.x).toBe(150);
    state = editorReducer(state, { type: 'undo' });
    expect(state.document.elements[0]?.x).toBe(100);
    expect(editorReducer(state, { type: 'undo' })).toBe(state);
    state = editorReducer(state, { type: 'redo' });
    expect(state.document.elements[0]?.x).toBe(150);
    // A new change forgets what was undone.
    state = editorReducer(state, { type: 'move', id: id(1), dx: 0, dy: 50 });
    expect(state.future).toEqual([]);
    expect(editorReducer(state, { type: 'redo' })).toBe(state);
  });

  it('a change that changes nothing is not a step', () => {
    const state = start();
    expect(editorReducer(state, { type: 'replace', element: table() })).toBe(state);
    expect(editorReducer(state, { type: 'remove', id: id(9) })).toBe(state);
  });

  it('the history has a limit', () => {
    let state = start();
    for (let n = 0; n < HISTORY_LIMIT + 20; n += 1) {
      state = editorReducer(state, { type: 'move', id: id(1), dx: n % 2 === 0 ? 10 : -10, dy: 0 });
    }
    expect(state.past).toHaveLength(HISTORY_LIMIT);
  });

  it('removing and duplicating; a table is never copied (one real table)', () => {
    let state = editorReducer(start(), {
      type: 'add',
      element: createElement('plant', id(2), { x: 500, y: 500 }, PLAN),
    });
    expect(state.selectedId).toBe(id(2));
    state = editorReducer(state, { type: 'duplicate', id: id(2), newId: id(3) });
    expect(state.document.elements.map((element) => element.id)).toEqual([id(1), id(2), id(3)]);
    expect(state.selectedId).toBe(id(3));
    expect(editorReducer(state, { type: 'duplicate', id: id(1), newId: id(4) })).toBe(state);
    state = editorReducer(state, { type: 'remove', id: id(3) });
    expect(state.selectedId).toBeNull();
    expect(state.document.elements).toHaveLength(2);
  });

  it('brings to front and back', () => {
    let state = editorReducer(start(), {
      type: 'add',
      element: createElement('plant', id(2), { x: 500, y: 500 }, PLAN),
    });
    state = editorReducer(state, { type: 'order', id: id(2), to: 'back' });
    expect(state.document.elements[0]?.id).toBe(id(2));
    expect(editorReducer(state, { type: 'order', id: id(2), to: 'back' })).toBe(state);
  });

  it('the room grows and shrinks on the grid, never smaller than what is in it', () => {
    let state = start(); // a table reaching to x 260, y 180
    state = editorReducer(state, { type: 'plan', width: 803, height: 600 });
    expect(state.document).toMatchObject({ width: 800, height: 600 });
    state = editorReducer(state, { type: 'plan', width: 100, height: 50 });
    expect(state.document).toMatchObject({ width: 260, height: 180 });
    state = editorReducer(state, { type: 'plan', width: 99_999, height: 600 });
    expect(state.document.width).toBe(20_000);
    expect(editorReducer(state, { type: 'undo' }).document.width).toBe(260);
  });

  it('loading the server draft is a fresh start, and the revision says what to save', () => {
    let state = editorReducer(start(), { type: 'move', id: id(1), dx: 10, dy: 0 });
    const revision = state.revision;
    state = editorReducer(state, { type: 'load', document: PLAN });
    expect(state.past).toEqual([]);
    expect(state.revision).toBe(revision);
    expect(placedTableIds(state.document).size).toBe(0);
  });
});
