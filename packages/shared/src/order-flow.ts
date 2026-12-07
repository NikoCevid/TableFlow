import type { OrderStatus, Role } from '@tableflow/types';
import { canTransition } from './order-state.ts';
import { allowedTransitionsForRole, allowedTransitionsForRoles } from './permissions.ts';

/**
 * The order flow venues work with (A-182, A-212 C): staff accept or cancel an
 * order, and "Dovršeno" on a table delivers its accepted orders (its own
 * route, not an order's transition). The state machine (order-state.ts) and
 * its database trigger still know every status; IN_PREPARATION and READY
 * remain for orders that already have them, and this flow does not move an
 * order there.
 *
 * An accepted order stays on the waiters' board, holds its guest session open
 * and protects its table from being deleted until it is delivered or
 * cancelled. (Until A-212 C it left by itself 15 minutes after its last
 * change.)
 */

/** Statuses of an order the venue accepted and that is not finished. */
export const ACCEPTED_ORDER_STATUSES = ['CONFIRMED', 'IN_PREPARATION', 'READY'] as const;

const FINISHED_STATUSES: readonly OrderStatus[] = ['DELIVERED', 'CANCELLED'];

export function isAcceptedStatus(status: OrderStatus): boolean {
  return (ACCEPTED_ORDER_STATUSES as readonly OrderStatus[]).includes(status);
}

/**
 * An order on the board, "in play": waiting, or accepted and not yet
 * delivered ("Dovršeno") or cancelled, however old.
 */
export function isOnBoard(order: { readonly status: OrderStatus }): boolean {
  return !FINISHED_STATUSES.includes(order.status);
}

/**
 * A change of one order this flow makes: accepting a waiting order, or
 * cancelling. Delivering is "Dovršeno" for a whole table, not one order's.
 */
export function isFlowTransition(from: OrderStatus, to: OrderStatus): boolean {
  if (!canTransition(from, to)) return false;
  return to === 'CANCELLED' || (from === 'PENDING' && to === 'CONFIRMED');
}

/** What `role` may do with an order now. This is what the API returns to the client. */
export function flowTransitionsForRole(role: Role, from: OrderStatus): readonly OrderStatus[] {
  return allowedTransitionsForRole(role, from).filter((to) => isFlowTransition(from, to));
}

/** `flowTransitionsForRole` for a membership with several roles (A-213 B16): the union. */
export function flowTransitionsForRoles(
  roles: readonly Role[],
  from: OrderStatus,
): readonly OrderStatus[] {
  return allowedTransitionsForRoles(roles, from).filter((to) => isFlowTransition(from, to));
}
