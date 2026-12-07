'use client';

import { FloorPlanDefs, FloorPlanShape } from '@tableflow/ui';
import {
  type KeyboardEvent,
  type PointerEvent,
  type Ref,
  type TouchEvent,
  type WheelEvent,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import {
  type FloorPlanDocument,
  type FloorPlanElement,
  seats,
} from '../../lib/floor-plan/elements.ts';
import {
  type Point,
  type Viewport,
  bottomRight,
  distance,
  fit,
  moved,
  pinch,
  resized,
  rotated,
  toPlan,
  zoomAt,
} from '../../lib/floor-plan/geometry.ts';

/** What the page needs to know about a real table to draw it. */
export interface PlanTable {
  readonly number: string;
  readonly capacity: number | null;
  /** Made on the editor and not yet published: drawn as a sketch. */
  readonly pending?: boolean;
  /** Its state on the board. */
  readonly tone?: 'free' | 'new' | 'accepted';
  /** A short text above it ("čeka objavu", "Nova (2)", "Prihvaćeno"). */
  readonly badge?: string;
  /** An icon before the badge's text: a bell for a new order, an alarm past the threshold. */
  readonly badgeIcon?: 'bell' | 'alarm';
  /** Accepted: a tick, not only a colour. */
  readonly mark?: 'check';
  /** Waiting for the publication: what its clock mark says on hover. */
  readonly markTitle?: string;
}

export interface PlanCanvasHandle {
  zoom(factor: number): void;
  fit(): void;
  /** The plan point under a screen point, or null when it is not over the canvas. */
  planPointAt(clientX: number, clientY: number): Point | null;
}

/** A finger moving less than this is a tap, not a drag. */
const TAP_SLOP_PX = 8;
/** Handles are this big on the screen (radius, so 46 px across: 44 with room for rounding), whatever the zoom. */
const HANDLE_PX = 23;

type Gesture =
  | {
      readonly kind: 'element';
      readonly pointerId: number;
      readonly mode: 'move' | 'resize' | 'rotate';
      readonly original: FloorPlanElement;
      readonly startScreen: Point;
      readonly startPlan: Point;
      moved: boolean;
    }
  | {
      readonly kind: 'pan';
      readonly pointerId: number;
      readonly startScreen: Point;
      readonly startViewport: Viewport;
      /** The element the finger came down on: a tap selects it. */
      readonly target: string | null;
      moved: boolean;
    }
  | {
      readonly kind: 'pinch';
      readonly ids: readonly [number, number];
      readonly start: { readonly viewport: Viewport; readonly a: Point; readonly b: Point };
    };

/**
 * A floor plan on the screen. Pan with one finger (or the mouse) on the floor,
 * zoom with two fingers or the wheel; `lockedView`: two fingers only. Editable: drag an element to move it, its
 * corner handle to resize it and its top handle to turn it; one finished gesture
 * is one `onChange`. Read-only: nothing moves, a table can still be tapped.
 */
export function PlanCanvas({
  document,
  tables,
  editable,
  selectedId = null,
  armed = false,
  label,
  elementLabel,
  captions,
  onSelect,
  onChange,
  onPlace,
  selectable = false,
  lockedView = false,
  ref,
}: {
  readonly document: FloorPlanDocument;
  readonly tables: ReadonlyMap<string, PlanTable>;
  readonly editable: boolean;
  readonly selectedId?: string | null;
  /** A palette item waits for a tap on the plan. */
  readonly armed?: boolean;
  readonly label: string;
  readonly elementLabel: (element: FloorPlanElement) => string;
  /** Names written on rooms, translated. */
  readonly captions: { readonly bar: string; readonly wc: string; readonly kitchen: string };
  readonly onSelect?: (id: string | null) => void;
  readonly onChange?: (element: FloorPlanElement) => void;
  readonly onPlace?: (at: Point) => void;
  /** Read-only, and its tables can be tapped (or chosen by keyboard): `onSelect` gets them. */
  readonly selectable?: boolean;
  /**
   * The waiter's board (A-213, 8): the view does not move by accident. One
   * finger (or the mouse) only selects; two fingers zoom and move it; the
   * wheel zooms only as a pinch (with Ctrl, as a trackpad's pinch sends it).
   */
  readonly lockedView?: boolean;
  readonly ref?: Ref<PlanCanvasHandle>;
}) {
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [viewport, setViewport] = useState<Viewport | null>(null);
  const [preview, setPreview] = useState<FloorPlanElement | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const pointers = useRef(new Map<number, Point>());
  const fitted = useRef<string | null>(null);
  /** A finger's tap just placed something (see onTouchEnd). */
  const placedByTouch = useRef(false);
  /** The user zoomed or panned: a change of the box keeps their view, centred. */
  const touched = useRef(false);
  const sizeNow = useRef<{ width: number; height: number } | null>(null);
  const plan = useRef(document);
  useEffect(() => {
    plan.current = document;
  });

  useEffect(() => {
    const element = box.current;
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry === undefined) return;
      const next = { width: entry.contentRect.width, height: entry.contentRect.height };
      const previous = sizeNow.current;
      sizeNow.current = next;
      setSize(next);
      // A panel opening beside the plan changes its box: the plan follows.
      setViewport((current) => {
        if (current === null || previous === null || !touched.current) {
          return fit(plan.current, next);
        }
        return {
          ...current,
          x: current.x + (next.width - previous.width) / 2,
          y: current.y + (next.height - previous.height) / 2,
        };
      });
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);

  // The whole plan in view when it first shows, and when its size changes.
  const fitKey = size === null ? null : `${String(document.width)}x${String(document.height)}`;
  useEffect(() => {
    if (size === null || fitKey === null || fitted.current === fitKey) return;
    fitted.current = fitKey;
    touched.current = false;
    // Measured by the observer: React's state follows the DOM here, nothing cascades.
    setViewport(fit(document, size));
  }, [size, fitKey, document]);

  const screenPoint = (clientX: number, clientY: number): Point => {
    const rect = svg.current?.getBoundingClientRect();
    return { x: clientX - (rect?.left ?? 0), y: clientY - (rect?.top ?? 0) };
  };

  useImperativeHandle(
    ref,
    () => ({
      zoom(factor) {
        if (size === null) return;
        touched.current = true;
        setViewport((current) =>
          current === null
            ? current
            : zoomAt(current, factor, { x: size.width / 2, y: size.height / 2 }),
        );
      },
      fit() {
        touched.current = false;
        if (size !== null) setViewport(fit(document, size));
      },
      planPointAt(clientX, clientY) {
        const rect = svg.current?.getBoundingClientRect();
        if (rect === undefined || viewport === null) return null;
        if (
          clientX < rect.left ||
          clientX > rect.right ||
          clientY < rect.top ||
          clientY > rect.bottom
        ) {
          return null;
        }
        return toPlan(viewport, { x: clientX - rect.left, y: clientY - rect.top });
      },
    }),
    [size, viewport, document],
  );

  const elementById = (id: string) => document.elements.find((element) => element.id === id);

  const startPinch = () => {
    const [a, b] = [...pointers.current.entries()];
    if (a === undefined || b === undefined || viewport === null) return;
    // A second finger turns whatever the first one was doing into a pinch.
    setPreview(null);
    gesture.current = {
      kind: 'pinch',
      ids: [a[0], b[0]],
      start: { viewport, a: a[1], b: b[1] },
    };
  };

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (viewport === null) return;
    const point = screenPoint(event.clientX, event.clientY);
    pointers.current.set(event.pointerId, point);
    event.currentTarget.setPointerCapture(event.pointerId);
    if (pointers.current.size === 2) {
      startPinch();
      return;
    }
    if (pointers.current.size > 2) return;

    const target = event.target as Element;
    const handle = target.closest('[data-handle]')?.getAttribute('data-handle');
    const elementId = target.closest('[data-element-id]')?.getAttribute('data-element-id');
    const element =
      editable && !armed && elementId !== undefined && elementId !== null
        ? elementById(elementId)
        : undefined;
    if (element !== undefined || (handle !== undefined && handle !== null && selectedId !== null)) {
      const original = element ?? elementById(selectedId ?? '');
      if (original !== undefined) {
        if (element !== undefined && element.id !== selectedId) onSelect?.(element.id);
        gesture.current = {
          kind: 'element',
          pointerId: event.pointerId,
          mode: handle === 'resize' ? 'resize' : handle === 'rotate' ? 'rotate' : 'move',
          original,
          startScreen: point,
          startPlan: toPlan(viewport, point),
          moved: false,
        };
        return;
      }
    }
    gesture.current = {
      kind: 'pan',
      pointerId: event.pointerId,
      startScreen: point,
      startViewport: viewport,
      target: elementId ?? null,
      moved: false,
    };
  };

  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    if (!pointers.current.has(event.pointerId) || viewport === null) return;
    const point = screenPoint(event.clientX, event.clientY);
    pointers.current.set(event.pointerId, point);
    const current = gesture.current;
    if (current === null) return;
    if (current.kind === 'pinch') {
      const a = pointers.current.get(current.ids[0]);
      const b = pointers.current.get(current.ids[1]);
      if (a !== undefined && b !== undefined) {
        touched.current = true;
        setViewport(pinch(current.start, a, b));
      }
      return;
    }
    if (current.pointerId !== event.pointerId) return;
    if (!current.moved && distance(point, current.startScreen) < TAP_SLOP_PX) return;
    current.moved = true;
    if (current.kind === 'pan') {
      // Locked: a finger that slides is not a tap, and moves nothing either.
      if (lockedView) return;
      touched.current = true;
      setViewport({
        ...current.startViewport,
        x: current.startViewport.x + point.x - current.startScreen.x,
        y: current.startViewport.y + point.y - current.startScreen.y,
      });
      return;
    }
    const plan = toPlan(viewport, point);
    const next =
      current.mode === 'move'
        ? moved(
            current.original,
            { x: plan.x - current.startPlan.x, y: plan.y - current.startPlan.y },
            document,
          )
        : current.mode === 'resize'
          ? // The corner follows the finger from where it took hold of the handle.
            resized(
              current.original,
              {
                x: bottomRight(current.original).x + plan.x - current.startPlan.x,
                y: bottomRight(current.original).y + plan.y - current.startPlan.y,
              },
              document,
            )
          : rotated(current.original, plan);
    setPreview(next);
  };

  const onPointerUp = (event: PointerEvent<SVGSVGElement>) => {
    const had = pointers.current.delete(event.pointerId);
    const current = gesture.current;
    if (!had || current === null) return;
    if (current.kind === 'pinch') {
      // The other finger lifts too before anything else starts.
      if (pointers.current.size === 0) gesture.current = null;
      return;
    }
    if (current.pointerId !== event.pointerId) return;
    gesture.current = null;
    if (current.kind === 'element') {
      if (preview !== null && current.moved) onChange?.(preview);
      setPreview(null);
      return;
    }
    if (current.moved || viewport === null) return;
    // A tap on the floor: place what is armed, or let go of the selection.
    if (armed) {
      placedByTouch.current = event.pointerType === 'touch';
      onPlace?.(toPlan(viewport, current.startScreen));
      return;
    }
    onSelect?.(current.target);
  };

  /**
   * After a finger's tap the browser sends mouse events and a click to whatever
   * is under that point AT THAT MOMENT. A tap that placed a table has just
   * opened the "Novi stol" dialog there, so that click pressed its "Odustani"
   * whenever the button happened to be under the finger, and the dialog closed
   * as it opened (A-199). Cancelling the touch's end cancels that click.
   */
  const onTouchEnd = (event: TouchEvent<SVGSVGElement>) => {
    if (!placedByTouch.current) return;
    placedByTouch.current = false;
    if (event.cancelable) event.preventDefault();
  };

  const onPointerCancel = (event: PointerEvent<SVGSVGElement>) => {
    pointers.current.delete(event.pointerId);
    gesture.current = null;
    setPreview(null);
  };

  const onWheel = (event: WheelEvent<SVGSVGElement>) => {
    if (viewport === null) return;
    if (lockedView && !event.ctrlKey && !event.metaKey) return;
    const factor = Math.exp(-event.deltaY * 0.0015);
    touched.current = true;
    setViewport(zoomAt(viewport, factor, screenPoint(event.clientX, event.clientY)));
  };

  const shown = (element: FloorPlanElement) =>
    preview !== null && preview.id === element.id ? preview : element;
  const selected =
    selectedId === null
      ? undefined
      : document.elements.find((element) => element.id === selectedId);
  const handleRadius = viewport === null ? 0 : HANDLE_PX / viewport.scale;

  return (
    <div
      ref={box}
      className={`plan-canvas tf-fp-canvas${armed ? ' plan-canvas--armed' : ''}${lockedView ? ' plan-canvas--locked' : ''}`}
      role="region"
      aria-label={label}
    >
      <svg
        ref={svg}
        className="plan-canvas__svg"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onTouchEnd={onTouchEnd}
        onWheel={onWheel}
        data-testid="plan-canvas"
      >
        <FloorPlanDefs />
        {viewport === null ? null : (
          <g
            transform={`translate(${String(viewport.x)} ${String(viewport.y)}) scale(${String(viewport.scale)})`}
          >
            <rect width={document.width} height={document.height} className="tf-fp-floor" />
            {editable ? <GridLines width={document.width} height={document.height} /> : null}
            {document.elements.map((original) => {
              const element = shown(original);
              const table = element.type === 'table' ? tables.get(element.tableId) : undefined;
              return (
                <g
                  key={element.id}
                  data-element-id={element.id}
                  data-type={element.type}
                  data-number={table?.number}
                  transform={`translate(${String(element.x)} ${String(element.y)}) rotate(${String(element.rotation)} ${String(element.w / 2)} ${String(element.h / 2)})`}
                  className={`plan-element${element.id === selectedId ? ' plan-element--selected' : ''}`}
                  {...(editable
                    ? {
                        tabIndex: 0,
                        role: 'button',
                        'aria-label': elementLabel(element),
                        'aria-pressed': element.id === selectedId,
                        onFocus: () => {
                          if (element.id !== selectedId) onSelect?.(element.id);
                        },
                        onKeyDown: (event: KeyboardEvent<SVGGElement>) => {
                          // Handled by the editor around the canvas.
                          if (event.key === 'Enter' || event.key === ' ') event.preventDefault();
                        },
                      }
                    : element.type === 'table' && selectable
                      ? {
                          tabIndex: 0,
                          role: 'button',
                          'aria-label': elementLabel(element),
                          'aria-pressed': element.id === selectedId,
                          onKeyDown: (event: KeyboardEvent<SVGGElement>) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              onSelect?.(element.id);
                            }
                          },
                        }
                      : element.type === 'table'
                        ? { role: 'img', 'aria-label': elementLabel(element) }
                        : { 'aria-hidden': true })}
                >
                  <FloorPlanShape
                    type={element.type}
                    w={element.w}
                    h={element.h}
                    {...(element.type === 'table'
                      ? {
                          shape: element.shape,
                          seats: seats(
                            element.shape,
                            table?.capacity ?? null,
                            element.w,
                            element.h,
                          ),
                          number: table?.number ?? '?',
                          tone: table?.pending === true ? 'pending' : (table?.tone ?? 'free'),
                          ...(table?.badge === undefined ? {} : { badge: table.badge }),
                          ...(table?.badgeIcon === undefined ? {} : { badgeIcon: table.badgeIcon }),
                          ...(table?.pending === true
                            ? {
                                mark: 'pending' as const,
                                ...(table.markTitle === undefined
                                  ? {}
                                  : { markTitle: table.markTitle }),
                              }
                            : table?.mark === undefined
                              ? {}
                              : { mark: table.mark }),
                        }
                      : {})}
                    {...(element.type === 'zone' ? { material: element.material } : {})}
                    {...(element.type === 'label'
                      ? { text: element.text }
                      : element.type === 'bar' ||
                          element.type === 'wc' ||
                          element.type === 'kitchen'
                        ? { text: captions[element.type] }
                        : {})}
                  />
                  {element.id === selectedId ? (
                    <rect
                      x={-6 / (viewport.scale || 1)}
                      y={-6 / (viewport.scale || 1)}
                      width={element.w + 12 / (viewport.scale || 1)}
                      height={element.h + 12 / (viewport.scale || 1)}
                      className="plan-selection"
                      strokeWidth={2 / viewport.scale}
                    />
                  ) : null}
                </g>
              );
            })}
            {editable && selected !== undefined ? (
              <Handles element={shown(selected)} radius={handleRadius} />
            ) : null}
          </g>
        )}
      </svg>
    </div>
  );
}

/** Corner (size) and top (rotation) handles, as big on the screen at every zoom. */
function Handles({
  element,
  radius,
}: {
  readonly element: FloorPlanElement;
  readonly radius: number;
}) {
  const { w, h } = element;
  const stalk = radius * 2.2;
  // Out of the corner, so that even a small table keeps its middle for moving it.
  const out = radius * 0.8;
  return (
    <g
      transform={`translate(${String(element.x)} ${String(element.y)}) rotate(${String(element.rotation)} ${String(w / 2)} ${String(h / 2)})`}
      aria-hidden="true"
    >
      <line
        x1={w / 2}
        y1={0}
        x2={w / 2}
        y2={-stalk}
        className="plan-handle-stalk"
        strokeWidth={radius / 8}
      />
      <g data-handle="rotate" className="plan-handle" data-testid="handle-rotate">
        <circle cx={w / 2} cy={-stalk} r={radius} className="plan-handle__hit" />
        <circle
          cx={w / 2}
          cy={-stalk}
          r={radius * 0.45}
          className="plan-handle__dot"
          strokeWidth={radius / 8}
        />
      </g>
      <line
        x1={w}
        y1={h}
        x2={w + out}
        y2={h + out}
        className="plan-handle-stalk"
        strokeWidth={radius / 8}
      />
      <g data-handle="resize" className="plan-handle" data-testid="handle-resize">
        <circle cx={w + out} cy={h + out} r={radius} className="plan-handle__hit" />
        <rect
          x={w + out - radius * 0.45}
          y={h + out - radius * 0.45}
          width={radius * 0.9}
          height={radius * 0.9}
          className="plan-handle__dot"
          strokeWidth={radius / 8}
        />
      </g>
    </g>
  );
}

/** Half-metre lines while editing: what the snap follows. */
function GridLines({ width, height }: { readonly width: number; readonly height: number }) {
  const lines: string[] = [];
  for (let x = 50; x < width; x += 50) lines.push(`M${String(x)} 0V${String(height)}`);
  for (let y = 50; y < height; y += 50) lines.push(`M0 ${String(y)}H${String(width)}`);
  return <path d={lines.join('')} className="plan-grid" aria-hidden="true" />;
}
