import { isTerminal } from '@tableflow/shared';
import type { StaffOrder } from './api.ts';
import { isUnattended } from './board.ts';

/**
 * The board by tables (A-187): what each table shows, derived from the orders
 * the server returned. Nothing here decides a status; it only groups them.
 */

/** What a table looks like on the plan. */
export type TableTone = 'free' | 'new' | 'accepted';

export interface TableState {
  readonly tableId: string;
  readonly number: string;
  readonly name: string | null;
  readonly tone: TableTone;
  /** The table's orders on the board, oldest first. */
  readonly orders: readonly StaffOrder[];
  /** Orders nobody has dealt with yet: waiting to be accepted, or accepted by the venue and not seen. */
  readonly newCount: number;
  /** Orders waiting to be accepted (PENDING). */
  readonly pendingCount: number;
  /** Accepted orders someone has dealt with: what "Dovršeno" delivers (A-212 C). */
  readonly acceptedCount: number;
  /** When the oldest new order was placed (the table's timer), or null. */
  readonly waitingSince: string | null;
}

const byCreated = (a: StaffOrder, b: StaffOrder) =>
  a.createdAt === b.createdAt ? a.number - b.number : a.createdAt < b.createdAt ? -1 : 1;

/**
 * Every table with an order on the board. A table with a new order is `new`;
 * one whose orders were all dealt with is `accepted` until "Dovršeno" delivers
 * them (A-212 C); a table that is not in the map is free, as it is again after
 * "Dovršeno".
 */
export function tableStates(orders: Iterable<StaffOrder>): ReadonlyMap<string, TableState> {
  const byTable = new Map<string, StaffOrder[]>();
  for (const order of orders) {
    if (isTerminal(order.status)) continue;
    const list = byTable.get(order.table.id);
    if (list === undefined) byTable.set(order.table.id, [order]);
    else list.push(order);
  }
  const states = new Map<string, TableState>();
  for (const [tableId, list] of byTable) {
    list.sort(byCreated);
    const fresh = list.filter(isUnattended);
    const first = list[0];
    if (first === undefined) continue;
    states.set(tableId, {
      tableId,
      number: first.table.number,
      name: first.table.name,
      tone: fresh.length > 0 ? 'new' : 'accepted',
      orders: list,
      newCount: fresh.length,
      pendingCount: list.filter((order) => order.status === 'PENDING').length,
      acceptedCount: list.length - fresh.length,
      waitingSince: fresh[0]?.createdAt ?? null,
    });
  }
  return states;
}

/** A published space, as the board needs it. */
export interface BoardSpace {
  readonly id: string;
  readonly document: {
    readonly elements: readonly { readonly type: string; readonly tableId?: string }[];
  };
}

/** Which space each table is placed on. */
export function placedOn(spaces: readonly BoardSpace[]): ReadonlyMap<string, string> {
  const placed = new Map<string, string>();
  for (const space of spaces) {
    for (const element of space.document.elements) {
      if (element.type === 'table' && element.tableId !== undefined) {
        placed.set(element.tableId, space.id);
      }
    }
  }
  return placed;
}

/** New orders per space ("Unutra · 1 nova"); a space with none is 0. */
export function newBySpace(
  spaces: readonly BoardSpace[],
  states: ReadonlyMap<string, TableState>,
): ReadonlyMap<string, number> {
  const placed = placedOn(spaces);
  const counts = new Map<string, number>(spaces.map((space) => [space.id, 0]));
  for (const state of states.values()) {
    const space = placed.get(state.tableId);
    if (space !== undefined) counts.set(space, (counts.get(space) ?? 0) + state.newCount);
  }
  return counts;
}

/** Tables with orders that no published space places, by number. */
export function offPlan(
  spaces: readonly BoardSpace[],
  states: ReadonlyMap<string, TableState>,
): readonly TableState[] {
  const placed = placedOn(spaces);
  return [...states.values()]
    .filter((state) => !placed.has(state.tableId))
    .sort((a, b) => a.number.localeCompare(b.number, 'hr', { numeric: true }));
}

/** "Čeka prihvat: N": orders waiting to be accepted, on every table. */
export function waitingForAcceptance(states: ReadonlyMap<string, TableState>): number {
  let count = 0;
  for (const state of states.values()) count += state.pendingCount;
  return count;
}
