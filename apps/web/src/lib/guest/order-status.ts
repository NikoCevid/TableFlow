import type { OrderStatus } from '../api.ts';

/** The steps a guest sees, in order. CANCELLED is shown on its own. */
export const GUEST_STEPS = ['PENDING', 'CONFIRMED'] as const;

/**
 * What the guest is told: sent, accepted or cancelled. An older order further
 * along (in preparation, ready, delivered) is simply accepted.
 */
export function guestStatus(status: OrderStatus): 'PENDING' | 'CONFIRMED' | 'CANCELLED' {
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
