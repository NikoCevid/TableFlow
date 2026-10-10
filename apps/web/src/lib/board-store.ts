import type { RealtimeEvent, StaffOrder } from './api.ts';
import {
  type BoardAction,
  type BoardState,
  EMPTY_BOARD,
  boardReducer,
  isCurrent,
} from './board.ts';
import type { SyncSink } from './sync.ts';

/**
 * The board's state outside React, so the sync can read the version it holds
 * at any moment (not the one of the last render). React reads it through
 * useSyncExternalStore.
 */
export class BoardStore implements SyncSink {
  private state: BoardState = EMPTY_BOARD;
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): BoardState => this.state;

  dispatch(action: BoardAction): void {
    const next = boardReducer(this.state, action);
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  replace(orders: readonly StaffOrder[]): void {
    this.dispatch({ type: 'replace', orders });
  }

  upsert(order: StaffOrder): void {
    this.dispatch({ type: 'upsert', order });
  }

  isCurrent(event: Pick<RealtimeEvent, 'id' | 'type' | 'version'>): boolean {
    return isCurrent(this.state, event);
  }
}
