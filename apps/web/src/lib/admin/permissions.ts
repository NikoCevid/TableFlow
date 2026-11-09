import type { Permission } from '@tableflow/shared';

/**
 * Whether to SHOW a control. The server decides on every request (and the
 * list comes from the server's answer); hiding is only a convenience.
 */
export function can(
  holder: { readonly permissions: readonly Permission[] },
  permission: Permission,
): boolean {
  return holder.permissions.includes(permission);
}

/** Any part of the administration is open to this member. */
export function canAdminister(membership: {
  readonly permissions: readonly Permission[];
}): boolean {
  return (
    can(membership, 'menu.write') ||
    can(membership, 'table.write') ||
    can(membership, 'member.read') ||
    can(membership, 'venue.update') ||
    can(membership, 'analytics.read') ||
    can(membership, 'audit.read')
  );
}
