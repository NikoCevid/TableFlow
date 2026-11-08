import { GRID, ROTATION_STEP, clamp, snap } from './elements.ts';
import type { FloorPlanDocument, FloorPlanElement } from './elements.ts';

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** How the plan sits on the screen: screen = plan × scale + offset. */
export interface Viewport {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

export const MIN_SCALE = 0.05;
export const MAX_SCALE = 4;

export function toPlan(viewport: Viewport, screen: Point): Point {
  return {
    x: (screen.x - viewport.x) / viewport.scale,
    y: (screen.y - viewport.y) / viewport.scale,
  };
}

/** The whole plan on the screen, centred, with a margin. */
export function fit(
  plan: Pick<FloorPlanDocument, 'width' | 'height'>,
  screen: { readonly width: number; readonly height: number },
  margin = 24,
): Viewport {
  const scale = clamp(
    Math.min((screen.width - 2 * margin) / plan.width, (screen.height - 2 * margin) / plan.height),
    MIN_SCALE,
    MAX_SCALE,
  );
  return {
    scale,
    x: (screen.width - plan.width * scale) / 2,
    y: (screen.height - plan.height * scale) / 2,
  };
}

/** Zoom by `factor` keeping the plan point under `at` (screen) where it is. */
export function zoomAt(viewport: Viewport, factor: number, at: Point): Viewport {
  const scale = clamp(viewport.scale * factor, MIN_SCALE, MAX_SCALE);
  const planPoint = toPlan(viewport, at);
  return { scale, x: at.x - planPoint.x * scale, y: at.y - planPoint.y * scale };
}

/**
 * Two fingers: the plan follows them. What was under the middle of the fingers
 * when they touched stays under their middle, and the distance between them scales.
 */
export function pinch(
  start: { readonly viewport: Viewport; readonly a: Point; readonly b: Point },
  a: Point,
  b: Point,
): Viewport {
  const startDistance = Math.max(distance(start.a, start.b), 1);
  const scale = clamp(
    (start.viewport.scale * distance(a, b)) / startDistance,
    MIN_SCALE,
    MAX_SCALE,
  );
  const planPoint = toPlan(start.viewport, middle(start.a, start.b));
  const now = middle(a, b);
  return { scale, x: now.x - planPoint.x * scale, y: now.y - planPoint.y * scale };
}

export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const middle = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** The element moved by `delta` (plan units), on the grid and inside the plan. */
export function moved(
  element: FloorPlanElement,
  delta: Point,
  plan: Pick<FloorPlanDocument, 'width' | 'height'>,
): FloorPlanElement {
  return {
    ...element,
    x: clamp(snap(element.x + delta.x), 0, plan.width - element.w),
    y: clamp(snap(element.y + delta.y), 0, plan.height - element.h),
  };
}

const radians = (degrees: number) => (degrees * Math.PI) / 180;

function rotate(point: Point, degrees: number): Point {
  const r = radians(degrees);
  return {
    x: point.x * Math.cos(r) - point.y * Math.sin(r),
    y: point.x * Math.sin(r) + point.y * Math.cos(r),
  };
}

/** Whether the element keeps its width equal to its height (round and square tables). */
export function keepsSquare(element: FloorPlanElement): boolean {
  return element.type === 'table' && element.shape !== 'rectangle';
}

/**
 * Resized by dragging its bottom-right corner to `pointer` (plan coordinates).
 * The opposite corner stays where it is on the plan, also when it is rotated.
 */
export function resized(
  element: FloorPlanElement,
  pointer: Point,
  plan: Pick<FloorPlanDocument, 'width' | 'height'>,
  minSize = GRID,
): FloorPlanElement {
  const centre = { x: element.x + element.w / 2, y: element.y + element.h / 2 };
  const offset = rotate({ x: -element.w / 2, y: -element.h / 2 }, element.rotation);
  const anchor = { x: centre.x + offset.x, y: centre.y + offset.y };
  // The pointer in the element's own frame, measured from the fixed corner.
  const local = rotate({ x: pointer.x - anchor.x, y: pointer.y - anchor.y }, -element.rotation);
  let w = clamp(snap(local.x), minSize, plan.width);
  let h = clamp(snap(local.y), minSize, plan.height);
  if (keepsSquare(element)) {
    const side = Math.max(w, h);
    w = side;
    h = side;
  }
  const newCentre = rotate({ x: w / 2, y: h / 2 }, element.rotation);
  const x = clamp(Math.round(anchor.x + newCentre.x - w / 2), 0, plan.width - w);
  const y = clamp(Math.round(anchor.y + newCentre.y - h / 2), 0, plan.height - h);
  return { ...element, w, h, x, y };
}

/** Where the element's bottom-right corner is on the plan, rotation included. */
export function bottomRight(element: FloorPlanElement): Point {
  const offset = rotate({ x: element.w / 2, y: element.h / 2 }, element.rotation);
  return { x: element.x + element.w / 2 + offset.x, y: element.y + element.h / 2 + offset.y };
}

/** Rotated so that its top points at `pointer`, in steps of 15°. */
export function rotated(element: FloorPlanElement, pointer: Point): FloorPlanElement {
  const centre = { x: element.x + element.w / 2, y: element.y + element.h / 2 };
  const degrees = (Math.atan2(pointer.y - centre.y, pointer.x - centre.x) * 180) / Math.PI + 90;
  return { ...element, rotation: normalised(snap(degrees, ROTATION_STEP)) };
}

/** Rotated by `step` degrees (keyboard, buttons). */
export function rotatedBy(element: FloorPlanElement, step: number): FloorPlanElement {
  return { ...element, rotation: normalised(element.rotation + step) };
}

export function normalised(degrees: number): number {
  return ((Math.round(degrees) % 360) + 360) % 360;
}

/** Width and height typed in: on the grid, inside the plan, square where it must be. */
export function sized(
  element: FloorPlanElement,
  size: { readonly w: number; readonly h: number },
  plan: Pick<FloorPlanDocument, 'width' | 'height'>,
): FloorPlanElement {
  let w = clamp(snap(size.w), GRID, plan.width);
  let h = clamp(snap(size.h), GRID, plan.height);
  if (keepsSquare(element)) {
    const side = w !== element.w ? w : h;
    w = side;
    h = side;
  }
  return {
    ...element,
    w,
    h,
    x: clamp(element.x, 0, plan.width - w),
    y: clamp(element.y, 0, plan.height - h),
  };
}
