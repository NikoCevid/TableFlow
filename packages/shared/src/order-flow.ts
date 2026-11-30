import type { OrderStatus, Role, Station } from '@tableflow/types';
import { canTransition } from './order-state.ts';
import { allowedTransitionsForRole, isKitchenStep } from './permissions.ts';

/**
 * The order flow venues work with (A-182): staff accept or cancel an order,
 * nothing in between. The state machine (order-state.ts) and its database
 * trigger still know every status; IN_PREPARATION, READY and DELIVERED remain
 * for orders that already have them, and this flow does not move an order there.
 */

/**
 * How long an accepted order stays on the waiters' board after its last change.
 * The same time decides when it stops holding a guest session open and stops
 * protecting its table from being deleted.
 */
export const ACCEPTED_VISIBLE_MINUTES = 15;

/** Statuses of an order the venue accepted and that is not finished. */
export const ACCEPTED_ORDER_STATUSES = ['CONFIRMED', 'IN_PREPARATION', 'READY'] as const;

const FINISHED_STATUSES: readonly OrderStatus[] = ['DELIVERED', 'CANCELLED'];

export function isAcceptedStatus(status: OrderStatus): boolean {
  return (ACCEPTED_ORDER_STATUSES as readonly OrderStatus[]).includes(status);
}

/** The earliest last change at which an accepted order still counts as recent. */
export function acceptedVisibleSince(now: Date | number): Date {
  return new Date(new Date(now).getTime() - ACCEPTED_VISIBLE_MINUTES * 60_000);
}

/**
 * An order on the board: nobody has dealt with it yet (it stays, however old),
 * or it was accepted a moment ago.
 */
export function isOnBoard(
  order: {
    readonly status: OrderStatus;
    readonly acknowledgedAt: Date | string | null;
    readonly updatedAt: Date | string;
    /** A-205 phase 2: a kitchen order stays until served or cancelled. */
    readonly kitchenFlow?: boolean;
    /** The same, as the API names it. */
    readonly flow?: 'simple' | 'kitchen';
  },
  now: Date | number,
): boolean {
  if (FINISHED_STATUSES.includes(order.status)) return false;
  if (order.status === 'PENDING' || order.acknowledgedAt === null) return true;
  if (order.kitchenFlow === true || order.flow === 'kitchen') return true;
  return new Date(order.updatedAt).getTime() >= acceptedVisibleSince(now).getTime();
}

/** A change this flow makes: accepting a waiting order, or cancelling. */
export function isFlowTransition(from: OrderStatus, to: OrderStatus): boolean {
  if (!canTransition(from, to)) return false;
  return to === 'CANCELLED' || (from === 'PENDING' && to === 'CONFIRMED');
}

/** What `role` may do with an order now. This is what the API returns to the client. */
export function flowTransitionsForRole(role: Role, from: OrderStatus): readonly OrderStatus[] {
  return allowedTransitionsForRole(role, from).filter((to) => isFlowTransition(from, to));
}

/**
 * The flow an order follows (A-205 phase 2), fixed when it is made: a café
 * order (A-182: accept or cancel) or a kitchen order (the whole state machine:
 * accepted, in preparation, ready, served).
 */
export type OrderFlow = 'simple' | 'kitchen';

export function flowOf(order: { readonly kitchenFlow: boolean }): OrderFlow {
  return order.kitchenFlow ? 'kitchen' : 'simple';
}

/** A change the order's own flow has. */
export function isTransitionOfFlow(flow: OrderFlow, from: OrderStatus, to: OrderStatus): boolean {
  return flow === 'kitchen' ? canTransition(from, to) : isFlowTransition(from, to);
}

/** What `role` may do with an order of `flow` now. What the API returns to the client. */
export function transitionsForRole(
  role: Role,
  flow: OrderFlow,
  from: OrderStatus,
): readonly OrderStatus[] {
  return flow === 'kitchen'
    ? allowedTransitionsForRole(role, from)
    : flowTransitionsForRole(role, from);
}

/**
 * A kitchen step taken by someone who is not the kitchen: an OWNER or MANAGER
 * from the board while the kitchen tablet is down. Marked in the history.
 */
export function isOutsideKitchen(role: Role, from: OrderStatus, to: OrderStatus): boolean {
  return isKitchenStep(from, to) && role !== 'KITCHEN';
}

/** After this long a kitchen order still not served is marked "zastarjelo" on the board. */
export const KITCHEN_STALE_MINUTES = 120;

/** A kitchen order accepted and not finished, made more than KITCHEN_STALE_MINUTES ago. */
export function isStaleKitchenOrder(
  order: {
    readonly status: OrderStatus;
    readonly kitchenFlow: boolean;
    readonly createdAt: Date | string;
  },
  now: Date | number,
): boolean {
  if (!order.kitchenFlow || !isAcceptedStatus(order.status)) return false;
  return (
    new Date(order.createdAt).getTime() < new Date(now).getTime() - KITCHEN_STALE_MINUTES * 60_000
  );
}

/**
 * A-205 phase 2c: where each line of a new order is prepared, and whether the
 * order follows the kitchen flow. Decided once, when the order is made:
 * - no `kitchen_flow`: a café order, every line at the BAR (A-182 exactly);
 * - `kitchen_flow` without `stations`: everything goes to the kitchen;
 * - with `stations`: each line at its product's station, else its category's;
 *   the order follows the kitchen flow when at least one line is KITCHEN. A
 *   drinks-only order is a café order, even in a restaurant.
 */
export function routeOrder(
  features: { readonly kitchenFlow: boolean; readonly stations: boolean },
  lines: readonly {
    readonly productStation: Station | null;
    readonly categoryStation: Station;
  }[],
): { readonly kitchenFlow: boolean; readonly stations: readonly Station[] } {
  if (!features.kitchenFlow) return { kitchenFlow: false, stations: lines.map(() => 'BAR') };
  if (!features.stations) return { kitchenFlow: true, stations: lines.map(() => 'KITCHEN') };
  const stations = lines.map((line) => line.productStation ?? line.categoryStation);
  if (!stations.includes('KITCHEN')) {
    return { kitchenFlow: false, stations: lines.map(() => 'BAR') };
  }
  return { kitchenFlow: true, stations };
}
