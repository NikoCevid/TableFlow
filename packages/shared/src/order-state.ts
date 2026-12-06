import {
  CANCEL_REASON_CODES_NEEDING_TEXT,
  ORDER_STATUSES,
  type CancelReasonCode,
  type OrderStatus,
} from '@tableflow/types';

/**
 * Order state machine. Single source of truth for which status changes exist.
 * The Postgres trigger `orders_before_update` mirrors this table, and the
 * database test suite checks every (from, to) pair against these functions.
 *
 *   PENDING        -> CONFIRMED | CANCELLED
 *   CONFIRMED      -> IN_PREPARATION | DELIVERED | CANCELLED
 *   IN_PREPARATION -> READY | CANCELLED
 *   READY          -> DELIVERED | CANCELLED
 *   DELIVERED, CANCELLED are terminal
 *
 * CONFIRMED -> DELIVERED is "Dovršeno" on the waiters' board (A-212 C): an
 * accepted order is taken to the table without the kitchen's steps.
 */
const TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['IN_PREPARATION', 'DELIVERED', 'CANCELLED'],
  IN_PREPARATION: ['READY', 'CANCELLED'],
  READY: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const INITIAL_ORDER_STATUS: OrderStatus = 'PENDING';

export function isOrderStatus(value: unknown): value is OrderStatus {
  return typeof value === 'string' && (ORDER_STATUSES as readonly string[]).includes(value);
}

export function allowedTransitions(from: OrderStatus): readonly OrderStatus[] {
  return TRANSITIONS[from];
}

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(status: OrderStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

/** Statuses in which preparation has started: cancelling is a manager decision. */
const STARTED: readonly OrderStatus[] = ['IN_PREPARATION', 'READY'];

/** Statuses of an order the venue has already accepted. */
const ACCEPTED: readonly OrderStatus[] = ['CONFIRMED', 'IN_PREPARATION', 'READY'];

/**
 * True when the transition may only be performed by MANAGER or OWNER:
 * cancelling an order whose preparation has already started.
 */
export function requiresManagerApproval(from: OrderStatus, to: OrderStatus): boolean {
  return to === 'CANCELLED' && STARTED.includes(from);
}

/**
 * True when a reason is mandatory: cancelling an order the venue has already
 * accepted (CONFIRMED, IN_PREPARATION or READY). Rejecting a PENDING order may
 * carry a reason but does not have to. See docs/DECISIONS.md (A-04).
 */
export function requiresReason(from: OrderStatus, to: OrderStatus): boolean {
  return to === 'CANCELLED' && ACCEPTED.includes(from);
}

/**
 * True when the staff's own text is mandatory for this rejection or
 * cancellation: an accepted order (A-04) or a code that tells the guest
 * nothing (OTHER, A-201), whether rejecting or cancelling.
 */
export function requiresReasonText(
  from: OrderStatus,
  to: OrderStatus,
  code: CancelReasonCode | null,
): boolean {
  if (to !== 'CANCELLED') return false;
  return (
    requiresReason(from, to) || (code !== null && CANCEL_REASON_CODES_NEEDING_TEXT.includes(code))
  );
}
