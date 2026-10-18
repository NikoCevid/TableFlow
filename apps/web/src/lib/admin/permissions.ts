import type { Permission } from '@tableflow/shared';
import type { Membership } from '../api.ts';

/**
 * Whether to SHOW a control. The server decides on every request (and the
 * list comes from the server's answer); hiding is only a convenience.
 */
export function can(membership: Pick<Membership, 'permissions'>, permission: Permission): boolean {
  return (membership.permissions as readonly string[]).includes(permission);
}

/** Any part of the administration is open to this member. */
export function canAdminister(membership: Pick<Membership, 'permissions'>): boolean {
  return (
    can(membership, 'menu.write') ||
    can(membership, 'table.write') ||
    can(membership, 'member.read') ||
    can(membership, 'venue.update') ||
    can(membership, 'analytics.read') ||
    can(membership, 'audit.read')
  );
}
