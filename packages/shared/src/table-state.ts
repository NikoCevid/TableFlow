import type { OrderStatus } from '@tableflow/types';
import { isOnBoard } from './order-flow.ts';

/**
 * What the board's floor plan shows on a table, derived from the orders it
 * already holds (the same list as the "Popis" view, so the two cannot disagree
 * and no query is added). A table with no order on the board is simply free.
 */
export interface TableBoardState {
  /** NEW while any order waits for someone to deal with it; else ACCEPTED. */
  readonly state: 'NEW' | 'ACCEPTED';
  readonly newCount: number;
  readonly acceptedCount: number;
  /** When the longest-waiting new order was placed; null without one. */
  readonly oldestNewAt: string | null;
}

interface BoardOrder {
  readonly table: { readonly id: string };
  readonly status: OrderStatus;
  readonly acknowledgedAt: Date | string | null;
  readonly createdAt: string;
  readonly updatedAt: Date | string;
}

export function tableStates(
  orders: Iterable<BoardOrder>,
  now: Date | number,
): ReadonlyMap<string, TableBoardState> {
  const states = new Map<string, TableBoardState>();
  for (const order of orders) {
    if (!isOnBoard(order, now)) continue;
    const before = states.get(order.table.id);
    const isNew = order.status === 'PENDING' || order.acknowledgedAt === null;
    const newCount = (before?.newCount ?? 0) + (isNew ? 1 : 0);
    const oldest = before?.oldestNewAt ?? null;
    states.set(order.table.id, {
      state: newCount > 0 ? 'NEW' : 'ACCEPTED',
      newCount,
      acceptedCount: (before?.acceptedCount ?? 0) + (isNew ? 0 : 1),
      oldestNewAt:
        isNew && (oldest === null || order.createdAt < oldest) ? order.createdAt : oldest,
    });
  }
  return states;
}

/** Tables with an order on the board that the published plans do not place. */
export function tablesOutsidePlans(
  states: ReadonlyMap<string, TableBoardState>,
  placed: ReadonlySet<string>,
): readonly string[] {
  return [...states.keys()].filter((tableId) => !placed.has(tableId));
}
