import type { OrderStatus } from '../api.ts';

/** The steps a guest sees, in order. CANCELLED is shown on its own. */
export const GUEST_STEPS = ['PENDING', 'CONFIRMED'] as const;

/** A kitchen order's steps after "accepted" (A-205 phase 2). */
export const KITCHEN_STEPS = ['IN_PREPARATION', 'READY', 'DELIVERED'] as const;

export type GuestStatus = 'PENDING' | 'CONFIRMED' | 'CANCELLED' | (typeof KITCHEN_STEPS)[number];

/**
 * What the guest is told. A café order (A-182): sent, accepted or cancelled;
 * an older order further along is simply accepted. A kitchen order (A-205
 * phase 2) says where it is: in preparation, ready, served.
 */
export function guestStatus(
  status: OrderStatus,
  flow: 'simple' | 'kitchen' = 'simple',
): GuestStatus {
  if (flow === 'kitchen') return status;
  return status === 'PENDING' || status === 'CANCELLED' ? status : 'CONFIRMED';
}

/** Index of the current step (CANCELLED: -1). */
export function stepIndex(status: OrderStatus): number {
  return (GUEST_STEPS as readonly OrderStatus[]).indexOf(guestStatus(status));
}

/** Not finished: followed live, because an accepted order can still be cancelled. */
export function isOpen(status: OrderStatus): boolean {
  return status !== 'DELIVERED' && status !== 'CANCELLED';
}

/** Which sentence of `cancelReason.*` the guest reads about a cancellation (A-201). */
export type GuestCancelMessage =
  'SOLD_OUT' | 'NOT_SERVING_NOW' | 'DUPLICATE' | 'ASK_STAFF' | 'legacy';

/**
 * The sentence for a cancellation's code. OTHER says what ASK_STAFF says (the
 * staff's own text is never sent to a guest). No code (an order older than
 * the codes, or an earlier answer replayed) and a code this page does not
 * know yet (a newer server) read as the general sentence; never an error.
 */
export function guestCancelMessage(code: unknown): GuestCancelMessage {
  switch (code) {
    case 'SOLD_OUT':
    case 'NOT_SERVING_NOW':
    case 'DUPLICATE':
    case 'ASK_STAFF':
      return code;
    case 'OTHER':
      return 'ASK_STAFF';
    default:
      return 'legacy';
  }
}
