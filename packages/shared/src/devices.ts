import { type Permission, isKitchenStep } from './permissions.ts';
import type { OrderStatus } from '@tableflow/types';

/**
 * The device account (A-205 phase 2e, Q-22): a paired kitchen tablet. Not a
 * user, not a member, not a role. It reads its station's kitchen orders and
 * takes the kitchen's two steps on them, nothing else.
 *
 * devices.test.ts holds an inline snapshot of DEVICE_PERMISSIONS; that
 * snapshot is the reviewed specification.
 */
export const DEVICE_PERMISSIONS: readonly Permission[] = ['order.read', 'order.transition'];

export function deviceMayUse(permission: Permission): boolean {
  return DEVICE_PERMISSIONS.includes(permission);
}

/** A device moves an order only by the kitchen's own steps: start and ready. */
export function deviceMayTransition(from: OrderStatus, to: OrderStatus): boolean {
  return isKitchenStep(from, to);
}

/** The device's cookie (`__Host-` prefixed wherever the browser can enforce it). */
export const DEVICE_COOKIE_NAME = 'tf_device';
/** A pairing link lives this long and is used once. */
export const DEVICE_PAIRING_TTL_MINUTES = 10;
/** A device's session lasts at most this long after pairing. */
export const DEVICE_SESSION_MAX_DAYS = 90;
/** A device not seen for this long is signed out. */
export const DEVICE_IDLE_DAYS = 14;
/** `last_seen_at` is written at most this often. */
export const DEVICE_SEEN_WRITE_SECONDS = 60;
/** A device's name ("Kuhinja 1"). */
export const DEVICE_NAME_MAX = 60;

/** The tablet's page that consumes a pairing link: the token travels behind `#`. */
export function devicePairingUrl(webOrigin: string, token: string): string {
  return `${webOrigin}/pair#token=${token}`;
}
