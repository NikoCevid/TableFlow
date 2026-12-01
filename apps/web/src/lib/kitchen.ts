import type { StaffOrder, TransitionTarget } from './api.ts';

/**
 * The kitchen screen (A-205 phase 2d): what it shows and the one step each
 * card offers. The server decides every step again; this only lays out.
 */

/** Za pripremu, U pripremi, Spremno (until a waiter serves it). */
export const KITCHEN_COLUMNS = ['CONFIRMED', 'IN_PREPARATION', 'READY'] as const;
export type KitchenColumn = (typeof KITCHEN_COLUMNS)[number];

/** A kitchen order as the kitchen screen's API answers it. */
export type KitchenOrder = StaffOrder & { readonly acceptedAt?: string | null };

const queueTime = (order: KitchenOrder) => new Date(order.acceptedAt ?? order.createdAt).getTime();

/** The orders of each column, the oldest acceptance first. Served or cancelled ones leave. */
export function kitchenColumns(
  orders: Iterable<KitchenOrder>,
): Readonly<Record<KitchenColumn, readonly KitchenOrder[]>> {
  const columns: Record<KitchenColumn, KitchenOrder[]> = {
    CONFIRMED: [],
    IN_PREPARATION: [],
    READY: [],
  };
  for (const order of orders) {
    if (order.flow !== 'kitchen') continue;
    if ((KITCHEN_COLUMNS as readonly string[]).includes(order.status)) {
      columns[order.status as KitchenColumn].push(order);
    }
  }
  for (const column of KITCHEN_COLUMNS) {
    columns[column].sort((a, b) => queueTime(a) - queueTime(b) || a.id.localeCompare(b.id));
  }
  return columns;
}

/** The card's one large button: "Počni" or "Spremno", if this user may take it. */
export function kitchenStep(order: KitchenOrder): TransitionTarget | null {
  const next: TransitionTarget | null =
    order.status === 'CONFIRMED'
      ? 'IN_PREPARATION'
      : order.status === 'IN_PREPARATION'
        ? 'READY'
        : null;
  return next !== null && order.allowedTransitions.includes(next) ? next : null;
}

/** Orders waiting to be started that were not there before: the screen sounds once for them. */
export function newToPrepare(
  known: ReadonlySet<string>,
  orders: Iterable<KitchenOrder>,
): readonly string[] {
  const fresh: string[] = [];
  for (const order of orders) {
    if (order.flow === 'kitchen' && order.status === 'CONFIRMED' && !known.has(order.id)) {
      fresh.push(order.id);
    }
  }
  return fresh;
}
