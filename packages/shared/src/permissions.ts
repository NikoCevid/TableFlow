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
 *
 * A-213: two roles, OWNER and WAITER. The owner sees everything of the venue
 * and runs the evening (prices, sold out, pauses, notes on request); setting
 * the venue up (menu, tables and QR codes, staff, settings) is the platform's
 * alone (PLATFORM_SETUP_PERMISSIONS).
 */
export const PERMISSIONS = [
  'venue.read',
  /** The venue's settings, guest sessions included (A-213: the platform's only). */
  'venue.update',
  'venue.update_legal',
  /**
   * Only `venues.ordering_enabled`: stop or resume QR ordering for the whole
   * venue (A-213). Owner and waiter; not the platform.
   */
  'venue.ordering',
  'member.read',
  'member.invite',
  'member.disable',
  'member.change_role',
  'table.read',
  'table.write',
  /**
   * Only `tables.ordering_enabled`: pause or resume QR ordering on one table
   * (A-212 B). Owner and waiter; not the platform.
   */
  'table.ordering',
  /** See a table's working code and download it to print (A-213): the owner too. */
  'qr.read',
  'qr.manage',
  'menu.read',
  'menu.write',
  /** Only a product's price, with If-Match and audited (A-213). The owner. */
  'menu.price',
  /** Only `products.available`: sold out or back on offer, nothing else (A-184). */
  'menu.availability',
  'order.read',
  'order.transition',
  'order.cancel_started',
  /** Remove the notes of an order on request (A-201 part 4). Never the platform's. */
  'order.notes.redact',
  'audit.read',
  'analytics.read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** Everyone who works the floor: the board, orders, sold out, pauses. */
const FLOOR: readonly Permission[] = [
  'venue.read',
  'venue.ordering',
  'table.read',
  'table.ordering',
  'menu.read',
  'menu.availability',
  'order.read',
  'order.transition',
];

/** What the owner has beyond the floor: seeing everything, a price, notes on request. */
const OWNER_ONLY: readonly Permission[] = [
  'member.read',
  'qr.read',
  'menu.price',
  'order.cancel_started',
  'order.notes.redact',
  'audit.read',
  'analytics.read',
];

const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  OWNER: new Set([...FLOOR, ...OWNER_ONLY]),
  WAITER: new Set(FLOOR),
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
 * (A-188, A-213): set it up. Its data, settings (legal ones and the guest
 * sessions' too), staff, tables and QR codes, the menu with its prices and
 * images. NEVER orders, guests, guest sessions, events, analytics or the
 * audit log: those permissions are not here, so every route that needs them
 * stays a 404 for the platform. Nor the evening's switches (pausing a table or
 * the venue): those are the venue's own.
 */
export const PLATFORM_SETUP_PERMISSIONS: readonly Permission[] = [
  'venue.read',
  'venue.update',
  'venue.update_legal',
  'member.read',
  'member.invite',
  'member.disable',
  'member.change_role',
  'table.read',
  'table.write',
  'qr.read',
  'qr.manage',
  'menu.read',
  'menu.write',
  'menu.availability',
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
 * would become) `target`? Prevents privilege escalation. Since A-213 nobody in
 * a venue holds `member.invite` or `member.change_role` (the platform manages
 * staff), so this is a second line only:
 *   OWNER  manages every role;
 *   WAITER manages nobody.
 *
 * The caller must additionally hold the matching permission, must not act on
 * themselves, and must not remove the last OWNER; those checks live in the
 * members service.
 */
export function canManageRole(actor: Role, _target: Role): boolean {
  return actor === 'OWNER';
}

/**
 * May a staff member with `role` move an order from `from` to `to`?
 *   WAITER: every valid transition except cancelling a started order;
 *   OWNER:  every valid transition.
 * Always false for transitions the state machine does not allow.
 */
export function canRoleTransition(role: Role, from: OrderStatus, to: OrderStatus): boolean {
  if (!canTransition(from, to)) return false;
  if (!hasPermission(role, 'order.transition')) return false;
  if (requiresManagerApproval(from, to)) return hasPermission(role, 'order.cancel_started');
  return true;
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

// -----------------------------------------------------------------------------
// Several roles per membership (A-213 B16)
// -----------------------------------------------------------------------------

/**
 * A membership's roles as stored and shown: no duplicates, in catalogue order
 * (OWNER before WAITER). Never empty for a real membership; an empty list is
 * kept empty here and refused by validation and the database.
 */
export function normalizeRoles(roles: readonly Role[]): readonly Role[] {
  return ROLES.filter((role) => roles.includes(role));
}

/**
 * The one role older readers still see (`role` in API answers, the database's
 * compatibility column): OWNER when the membership holds it, else WAITER.
 */
export function primaryRole(roles: readonly Role[]): Role {
  return roles.includes('OWNER') ? 'OWNER' : 'WAITER';
}

/** A membership may do what ANY of its roles may: the union, never more. */
export function rolesHavePermission(roles: readonly Role[], permission: Permission): boolean {
  return roles.some((role) => hasPermission(role, permission));
}

/** Permissions of a membership with these roles, in catalogue order (the union). */
export function permissionsForRoles(roles: readonly Role[]): readonly Permission[] {
  return PERMISSIONS.filter((permission) => rolesHavePermission(roles, permission));
}

/** `canRoleTransition` for a membership: allowed when one of its roles allows it. */
export function canRolesTransition(
  roles: readonly Role[],
  from: OrderStatus,
  to: OrderStatus,
): boolean {
  return roles.some((role) => canRoleTransition(role, from, to));
}

/** Transitions a membership with these roles may perform from `from`. */
export function allowedTransitionsForRoles(
  roles: readonly Role[],
  from: OrderStatus,
): readonly OrderStatus[] {
  const targets: readonly OrderStatus[] = [
    'CONFIRMED',
    'IN_PREPARATION',
    'READY',
    'DELIVERED',
    'CANCELLED',
  ];
  return targets.filter((to) => canRolesTransition(roles, from, to));
}
