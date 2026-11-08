import {
  type FloorPlanDocument,
  type FloorPlanElement,
  clamp,
  insertionIndex,
  snap,
} from './elements.ts';
import { moved } from './geometry.ts';

/** How many steps back "Poništi" goes. */
export const HISTORY_LIMIT = 100;

export interface EditorState {
  readonly document: FloorPlanDocument;
  readonly selectedId: string | null;
  readonly past: readonly FloorPlanDocument[];
  readonly future: readonly FloorPlanDocument[];
  /** Raised by every change of the document the user made: what the autosave follows. */
  readonly revision: number;
}

export type EditorAction =
  /** The draft as the server has it: a new start, nothing to undo. */
  | { readonly type: 'load'; readonly document: FloorPlanDocument }
  | { readonly type: 'select'; readonly id: string | null }
  | { readonly type: 'add'; readonly element: FloorPlanElement }
  /** One finished gesture or edit: one step of history. */
  | { readonly type: 'replace'; readonly element: FloorPlanElement }
  | { readonly type: 'remove'; readonly id: string }
  | { readonly type: 'duplicate'; readonly id: string; readonly newId: string }
  | { readonly type: 'move'; readonly id: string; readonly dx: number; readonly dy: number }
  | { readonly type: 'order'; readonly id: string; readonly to: 'front' | 'back' }
  /** The room's size: never smaller than what is placed in it. */
  | { readonly type: 'plan'; readonly width: number; readonly height: number }
  | { readonly type: 'undo' }
  | { readonly type: 'redo' };

export function initialEditorState(document: FloorPlanDocument): EditorState {
  return { document, selectedId: null, past: [], future: [], revision: 0 };
}

function changed(state: EditorState, document: FloorPlanDocument, selectedId = state.selectedId) {
  if (document === state.document) return state;
  return {
    document,
    selectedId,
    past: [...state.past, state.document].slice(-HISTORY_LIMIT),
    future: [],
    revision: state.revision + 1,
  };
}

const withElements = (document: FloorPlanDocument, elements: readonly FloorPlanElement[]) => ({
  ...document,
  elements: [...elements],
});

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  const { document } = state;
  switch (action.type) {
    case 'load':
      return {
        ...initialEditorState(action.document),
        selectedId: action.document.elements.some((element) => element.id === state.selectedId)
          ? state.selectedId
          : null,
        revision: state.revision,
      };
    case 'select':
      return { ...state, selectedId: action.id };
    case 'add': {
      const at = insertionIndex(document, action.element);
      const elements = [...document.elements];
      elements.splice(at, 0, action.element);
      return changed(state, withElements(document, elements), action.element.id);
    }
    case 'replace': {
      const current = document.elements.find((element) => element.id === action.element.id);
      if (current === undefined || sameElement(current, action.element)) return state;
      return changed(
        state,
        withElements(
          document,
          document.elements.map((element) =>
            element.id === action.element.id ? action.element : element,
          ),
        ),
      );
    }
    case 'remove': {
      if (!document.elements.some((element) => element.id === action.id)) return state;
      return changed(
        state,
        withElements(
          document,
          document.elements.filter((element) => element.id !== action.id),
        ),
        state.selectedId === action.id ? null : state.selectedId,
      );
    }
    case 'duplicate': {
      const original = document.elements.find((element) => element.id === action.id);
      // A table stands for one real table: it is never copied.
      if (original === undefined || original.type === 'table') return state;
      const copy = moved({ ...original, id: action.newId }, { x: 20, y: 20 }, document);
      const at = document.elements.indexOf(original) + 1;
      const elements = [...document.elements];
      elements.splice(at, 0, copy);
      return changed(state, withElements(document, elements), copy.id);
    }
    case 'move': {
      const current = document.elements.find((element) => element.id === action.id);
      if (current === undefined) return state;
      return editorReducer(state, {
        type: 'replace',
        element: moved(current, { x: action.dx, y: action.dy }, document),
      });
    }
    case 'order': {
      const current = document.elements.find((element) => element.id === action.id);
      if (current === undefined) return state;
      const others = document.elements.filter((element) => element.id !== action.id);
      const elements = action.to === 'front' ? [...others, current] : [current, ...others];
      if (elements.every((element, index) => element === document.elements[index])) return state;
      return changed(state, withElements(document, elements));
    }
    case 'plan': {
      const needed = planExtent(document);
      const width = clamp(snap(action.width), Math.max(PLAN_MIN, needed.width), PLAN_MAX);
      const height = clamp(snap(action.height), Math.max(PLAN_MIN, needed.height), PLAN_MAX);
      if (width === document.width && height === document.height) return state;
      return changed(state, { ...document, width, height });
    }
    case 'undo': {
      const previous = state.past.at(-1);
      if (previous === undefined) return state;
      return {
        document: previous,
        selectedId: keepSelection(previous, state.selectedId),
        past: state.past.slice(0, -1),
        future: [state.document, ...state.future],
        revision: state.revision + 1,
      };
    }
    case 'redo': {
      const next = state.future[0];
      if (next === undefined) return state;
      return {
        document: next,
        selectedId: keepSelection(next, state.selectedId),
        past: [...state.past, state.document],
        future: state.future.slice(1),
        revision: state.revision + 1,
      };
    }
  }
}

function keepSelection(document: FloorPlanDocument, id: string | null): string | null {
  return id !== null && document.elements.some((element) => element.id === id) ? id : null;
}

function sameElement(a: FloorPlanElement, b: FloorPlanElement): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The room's limits, as the server takes them (centimetres). */
export const PLAN_MIN = 100;
export const PLAN_MAX = 20_000;

/** How far right and down the placed elements reach. */
export function planExtent(document: FloorPlanDocument): { width: number; height: number } {
  return document.elements.reduce(
    (extent, element) => ({
      width: Math.max(extent.width, element.x + element.w),
      height: Math.max(extent.height, element.y + element.h),
    }),
    { width: 0, height: 0 },
  );
}

/** The real tables a document places. */
export function placedTableIds(document: FloorPlanDocument): ReadonlySet<string> {
  return new Set(
    document.elements.flatMap((element) => (element.type === 'table' ? [element.tableId] : [])),
  );
}
