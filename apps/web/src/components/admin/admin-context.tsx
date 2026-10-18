'use client';

import { createContext, useContext } from 'react';
import type { Me, Membership } from '../../lib/api.ts';

export interface AdminContextValue {
  readonly me: Me;
  readonly membership: Membership;
  readonly venueId: string;
}

export const AdminContext = createContext<AdminContextValue | null>(null);

export function useAdmin(): AdminContextValue {
  const value = useContext(AdminContext);
  if (value === null) throw new Error('useAdmin outside the admin layout');
  return value;
}

export const ADMIN_ROUTES = {
  overview: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/admin`,
  menu: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/admin/menu`,
  tables: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/admin/tables`,
  printQr: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/admin/tables/print`,
  staff: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/admin/staff`,
  settings: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/admin/settings`,
  orders: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/admin/orders`,
  analytics: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/admin/analytics`,
  audit: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/admin/audit`,
} as const;
