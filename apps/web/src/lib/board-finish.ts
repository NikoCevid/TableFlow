import { isTerminal, uuidv7 } from '@tableflow/shared';
import type { StaffOrder } from './api.ts';

/**
 * "Dovršeno" without a question (A-214, 3). The waiter presses it, the table
 * shows as finished at once, and "Stol N dovršen · Poništi" stays for this
 * long; only then is the request sent (at once if the page goes to the
 * background or closes). Success is said only after the server's answer; a
 * failure puts the table back as it was.
 */
export const FINISH_UNDO_MS = 5000;

/** A "Dovršeno" that was pressed and not yet answered by the server. */
export interface PendingFinish {
  /** The request's Idempotency-Key, and this entry's id. */
  readonly key: string;
  readonly tableId: string;
  readonly number: string;
  /**
   * The table's accepted orders when it was pressed: only these are delivered.
   * An order accepted later stays accepted; one sent later waits anyway.
   */
  readonly orderIds: readonly string[];
  /** `Date.now()` of the press. */
  readonly pressedAt: number;
  /** Sent to the server: it can no longer be undone. */
  readonly sending: boolean;
}

/** The orders "Dovršeno" delivers: the table's accepted ones (not those waiting, not the closed). */
export function finishOrderIds(orders: Iterable<StaffOrder>): string[] {
  const ids: string[] = [];
  for (const order of orders) {
    if (order.status !== 'PENDING' && !isTerminal(order.status)) ids.push(order.id);
  }
  return ids;
}

/**
 * The board as the waiter should see it now: the orders of every pending
 * "Dovršeno" shown as delivered at the moment of the press. Only an order
 * still accepted is changed: one the server has meanwhile delivered or
 * cancelled is shown as the server has it. Nothing else is touched, an order
 * that arrived for the table after the press included. Returns the same map
 * when nothing is pending.
 */
export function withPendingFinishes(
  orders: ReadonlyMap<string, StaffOrder>,
  pending: readonly PendingFinish[],
): ReadonlyMap<string, StaffOrder> {
  if (pending.length === 0) return orders;
  const shown = new Map(orders);
  for (const finish of pending) {
    const at = new Date(finish.pressedAt).toISOString();
    for (const id of finish.orderIds) {
      const order = orders.get(id);
      if (order === undefined || order.status === 'PENDING' || isTerminal(order.status)) continue;
      shown.set(id, { ...order, status: 'DELIVERED', updatedAt: at, allowedTransitions: [] });
    }
  }
  return shown;
}

/** A "Dovršeno" just pressed for a table: a new key, now, the orders it delivers. */
export function pressedFinish(
  table: { readonly tableId: string; readonly number: string },
  orderIds: readonly string[],
  now: number = Date.now(),
): PendingFinish {
  return {
    key: uuidv7(),
    tableId: table.tableId,
    number: table.number,
    orderIds,
    pressedAt: now,
    sending: false,
  };
}

/** How long a pending "Dovršeno" has been held, for the server (`heldMs`), within its limit. */
export function heldMs(finish: Pick<PendingFinish, 'pressedAt'>, now: number = Date.now()): number {
  return Math.min(Math.max(0, Math.round(now - finish.pressedAt)), 10 * 60_000);
}
