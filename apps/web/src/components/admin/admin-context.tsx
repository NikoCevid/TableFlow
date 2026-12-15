'use client';

import { type Permission, canManageRole } from '@tableflow/shared';
import type { Role } from '@tableflow/types';
import { createContext, useContext } from 'react';
import type { Me } from '../../lib/api.ts';

/**
 * Who uses the administration pages, as far as they need to know: a member of
 * the venue, or a platform administrator setting it up (A-188), who is never a
 * member. The server decides on every request; this only shows or hides.
 */
export interface AdminAccess {
  readonly venueName: string;
  readonly permissions: readonly Permission[];
  /** The member's roles (A-213 B16: one or more); null for a platform administrator. */
  readonly roles: readonly Role[] | null;
}

/** Where the pages link to: the venue's administration, or the platform's workspace. */
export interface AdminRoutes {
  readonly overview: (venueId: string) => string;
  readonly menu: (venueId: string) => string;
  /** Quick entry of base prices (A-225). */
  readonly basePrices: (venueId: string) => string;
  readonly tables: (venueId: string) => string;
  readonly printQr: (venueId: string) => string;
  readonly staff: (venueId: string) => string;
  readonly settings: (venueId: string) => string;
}

export interface AdminContextValue {
  readonly me: Me;
  readonly access: AdminAccess;
  readonly venueId: string;
  readonly routes: AdminRoutes;
}

export const AdminContext = createContext<AdminContextValue | null>(null);

export function useAdmin(): AdminContextValue {
  const value = useContext(AdminContext);
  if (value === null) throw new Error('useAdmin outside the admin layout');
  return value;
}

/**
 * May these hands invite, disable or re-role a member holding `targets`? The platform manages
 * every role; a member only with the staff permissions, which since A-213 no
 * role of a venue holds (the owner sees the staff, read-only).
 */
export function mayManageRole(access: AdminAccess, targets: readonly Role[]): boolean {
  const roles = access.roles;
  if (roles === null) return true;
  const staffWrite: readonly Permission[] = [
    'member.invite',
    'member.disable',
    'member.change_role',
  ];
  return (
    staffWrite.some((permission) => access.permissions.includes(permission)) &&
    targets.every((target) => roles.some((role) => canManageRole(role, target)))
  );
}

const at = (venueId: string, path = '') => `/venues/${encodeURIComponent(venueId)}/admin${path}`;
const workspace = (venueId: string, path = '') =>
  `/platform/venues/${encodeURIComponent(venueId)}${path}`;

export const ADMIN_ROUTES = {
  overview: (venueId: string) => at(venueId),
  live: (venueId: string) => at(venueId, '/live'),
  menu: (venueId: string) => at(venueId, '/menu'),
  basePrices: (venueId: string) => at(venueId, '/menu/base-prices'),
  tables: (venueId: string) => at(venueId, '/tables'),
  printQr: (venueId: string) => at(venueId, '/tables/print'),
  staff: (venueId: string) => at(venueId, '/staff'),
  settings: (venueId: string) => at(venueId, '/settings'),
  orders: (venueId: string) => at(venueId, '/orders'),
  analytics: (venueId: string) => at(venueId, '/analytics'),
  audit: (venueId: string) => at(venueId, '/audit'),
} as const;

/** The platform's workspace of one venue (A-188): no orders, analytics or audit here. */
export const WORKSPACE_ROUTES = {
  overview: (venueId: string) => workspace(venueId),
  menu: (venueId: string) => workspace(venueId, '/menu'),
  basePrices: (venueId: string) => workspace(venueId, '/menu/base-prices'),
  tables: (venueId: string) => workspace(venueId, '/tables'),
  printQr: (venueId: string) => workspace(venueId, '/tables/print'),
  floorPlans: (venueId: string) => workspace(venueId, '/floor-plans'),
  staff: (venueId: string) => workspace(venueId, '/staff'),
  settings: (venueId: string) => workspace(venueId, '/settings'),
  /** A-218: table stands and the printed guides. */
  materials: (venueId: string) => workspace(venueId, '/materials'),
} as const;
