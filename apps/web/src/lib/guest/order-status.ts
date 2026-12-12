import type { OrderStatus } from '../api.ts';

/** The steps a guest sees, in order. CANCELLED is shown on its own. */
export const GUEST_STEPS = ['PENDING', 'CONFIRMED', 'DELIVERED'] as const;

export type GuestStatus = (typeof GUEST_STEPS)[number] | 'CANCELLED';

/**
 * What the guest is told: sent, accepted, delivered ("Dovršeno", A-212 C) or
 * cancelled. An older order in preparation or ready is simply accepted.
 */
export function guestStatus(status: OrderStatus): GuestStatus {
  return status === 'PENDING' || status === 'CANCELLED' || status === 'DELIVERED'
    ? status
    : 'CONFIRMED';
}

/**
 * The heading and line of the "just sent" screen (A-224): thanks while it
 * waits, "accepted" once the waiter took it, changing with the pill under it.
 * Delivered and cancelled keep the thanks (the pill and the reason say more).
 */
export function placedText(status: OrderStatus): {
  readonly title: 'placedTitle' | 'acceptedTitle';
  readonly intro: 'placedIntro' | 'acceptedIntro';
} {
  return guestStatus(status) === 'CONFIRMED'
    ? { title: 'acceptedTitle', intro: 'acceptedIntro' }
    : { title: 'placedTitle', intro: 'placedIntro' };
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
  'SOLD_OUT' | 'NOT_SERVING_NOW' | 'DUPLICATE' | 'ASK_STAFF' | 'NOBODY_AT_TABLE' | 'legacy';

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
    case 'NOBODY_AT_TABLE':
      return code;
    case 'OTHER':
      return 'ASK_STAFF';
    default:
      return 'legacy';
  }
}
