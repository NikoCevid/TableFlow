import type { OrderStatus, Role } from '@tableflow/types';
import { canTransition } from './order-state.ts';
import { allowedTransitionsForRole } from './permissions.ts';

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
  },
  now: Date | number,
): boolean {
  if (FINISHED_STATUSES.includes(order.status)) return false;
  if (order.status === 'PENDING' || order.acknowledgedAt === null) return true;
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
