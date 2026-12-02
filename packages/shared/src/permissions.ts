import { ROLES, type OrderStatus, type Role } from '@tableflow/types';
import { canTransition, requiresManagerApproval } from './order-state.ts';

/**
 * RBAC. The ONLY place where "who may do what" is defined.
 *
 * The server is always the authority. The web app may import this catalogue
 * solely to hide controls the user cannot use.
 *
 * permissions.test.ts holds an inline snapshot of the whole matrix; that
 * snapshot is the reviewed specification. Changing this file must show up as a
 * snapshot diff in code review.
 */
export const PERMISSIONS = [
  'venue.read',
  'venue.update',
  'venue.update_legal',
  /**
   * The venue's type and features (A-205). NO role holds it: only the platform
   * (PLATFORM_SETUP_PERMISSIONS). The owner sees them, never changes them.
   */
  'venue.features',
  'member.read',
  'member.invite',
  'member.disable',
  'member.change_role',
  'table.read',
  'table.write',
  'qr.manage',
  'menu.read',
  'menu.write',
  /** Only `products.available`: sold out or back on offer, nothing else (A-184). */
  'menu.availability',
  'order.read',
  'order.transition',
  'order.cancel_started',
  /** Remove the notes of an order on request (A-201 part 4). Never the platform's. */
  'order.notes.redact',
  'audit.read',
  'analytics.read',
  /**
   * Pair a kitchen tablet (A-205 phase 2e): the venue's OWNER and MANAGER
   * only. NEVER the platform: a paired device would hand it the venue's
   * orders and guests' notes (A-188 to A-190, A-195).
   */
  'device.pair',
  /** See the paired devices and revoke one: OWNER, MANAGER and the platform (audited as PLATFORM). */
  'device.manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const EVERYONE: readonly Permission[] = [
  'venue.read',
  'table.read',
  'menu.read',
  'menu.availability',
  'order.read',
  'order.transition',
];

const MANAGEMENT: readonly Permission[] = [
  'venue.update',
  'member.read',
  'member.invite',
  'member.disable',
  'table.write',
  'qr.manage',
  'menu.write',
  'order.cancel_started',
  'order.notes.redact',
  'audit.read',
  'analytics.read',
  'device.pair',
  'device.manage',
];

const OWNER_ONLY: readonly Permission[] = ['venue.update_legal', 'member.change_role'];

const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  OWNER: new Set([...EVERYONE, ...MANAGEMENT, ...OWNER_ONLY]),
  MANAGER: new Set([...EVERYONE, ...MANAGEMENT]),
  WAITER: new Set(EVERYONE),
  KITCHEN: new Set(EVERYONE),
};

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export function isPermission(value: unknown): value is Permission {
  return typeof value === 'string' && (PERMISSIONS as readonly string[]).includes(value);
}

export function hasPermission(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].has(permission);
}

/** Permissions of a role, in catalogue order. */
export function permissionsFor(role: Role): readonly Permission[] {
  return PERMISSIONS.filter((permission) => ROLE_PERMISSIONS[role].has(permission));
}

/**
 * What a platform administrator may do on a venue they are not a member of
 * (A-188): set it up. Its data, settings (legal ones too), staff, tables and QR
 * codes, the menu with its prices and images. NEVER orders, guests, guest
 * sessions, events, analytics or the audit log: those permissions are not here,
 * so every route that needs them stays a 404 for the platform.
 */
export const PLATFORM_SETUP_PERMISSIONS: readonly Permission[] = [
  'venue.read',
  'venue.update',
  'venue.update_legal',
  // A-205: the platform's own; no role of a venue holds it.
  'venue.features',
  'member.read',
  'member.invite',
  'member.disable',
  'member.change_role',
  'table.read',
  'table.write',
  'qr.manage',
  'menu.read',
  'menu.write',
  'menu.availability',
  // A-205 phase 2e: list and revoke kitchen devices; never pair one (`device.pair`).
  'device.manage',
];

export function platformMayUse(permission: Permission): boolean {
  return PLATFORM_SETUP_PERMISSIONS.includes(permission);
}

/**
 * Roles that must have MFA enrolled: none since A-192. Only a platform
 * administrator (a user flag, not a role) must; for everyone else a second
 * factor is optional (asked for once they turned it on).
 */
export const MFA_REQUIRED_ROLES: readonly Role[] = [];

export function roleRequiresMfa(role: Role): boolean {
  return MFA_REQUIRED_ROLES.includes(role);
}

/**
 * May `actor` invite, disable, remove or re-role a member whose role is (or
 * would become) `target`? Prevents privilege escalation:
 *   OWNER   manages every role;
 *   MANAGER manages WAITER and KITCHEN only;
 *   WAITER and KITCHEN manage nobody.
 *
 * This is the role-level rule only. The caller must additionally hold the
 * matching permission, must not act on themselves, and must not remove the
 * last OWNER; those checks live in the members service.
 */
export function canManageRole(actor: Role, target: Role): boolean {
  if (actor === 'OWNER') return true;
  if (actor === 'MANAGER') return target === 'WAITER' || target === 'KITCHEN';
  return false;
}

/**
 * May a staff member with `role` move an order from `from` to `to`?
 *   KITCHEN: only the kitchen's steps, CONFIRMED -> IN_PREPARATION and
 *            IN_PREPARATION -> READY;
 *   WAITER:  accepting, serving and cancelling an order not started; never
 *            the kitchen's steps (A-205 phase 2);
 *   MANAGER, OWNER: every valid transition (the kitchen's steps too, when the
 *            kitchen tablet is down: marked as outside the kitchen).
 * Always false for transitions the state machine does not allow.
 */
export function canRoleTransition(role: Role, from: OrderStatus, to: OrderStatus): boolean {
  if (!canTransition(from, to)) return false;
  if (!hasPermission(role, 'order.transition')) return false;
  if (requiresManagerApproval(from, to)) return hasPermission(role, 'order.cancel_started');
  if (role === 'KITCHEN') return isKitchenStep(from, to);
  if (role === 'WAITER') return !isKitchenStep(from, to);
  return true;
}

/** The kitchen's own steps: starting and finishing preparation. */
export function isKitchenStep(from: OrderStatus, to: OrderStatus): boolean {
  return (
    (from === 'CONFIRMED' && to === 'IN_PREPARATION') ||
    (from === 'IN_PREPARATION' && to === 'READY')
  );
}

/** Transitions `role` may perform from `from`. This is what the API returns to the client. */
export function allowedTransitionsForRole(role: Role, from: OrderStatus): readonly OrderStatus[] {
  const targets: readonly OrderStatus[] = [
    'CONFIRMED',
    'IN_PREPARATION',
    'READY',
    'DELIVERED',
    'CANCELLED',
  ];
  return targets.filter((to) => canRoleTransition(role, from, to));
}
