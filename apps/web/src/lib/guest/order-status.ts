import type { OrderStatus } from '../api.ts';

/** The steps a guest sees, in order. CANCELLED is shown on its own. */
export const GUEST_STEPS = [
  'PENDING',
  'CONFIRMED',
  'IN_PREPARATION',
  'READY',
  'DELIVERED',
] as const;

/** Index of the current step (CANCELLED: -1). */
export function stepIndex(status: OrderStatus): number {
  return (GUEST_STEPS as readonly OrderStatus[]).indexOf(status);
}

/** Still moving: worth following live. */
export function isOpen(status: OrderStatus): boolean {
  return status !== 'DELIVERED' && status !== 'CANCELLED';
}
