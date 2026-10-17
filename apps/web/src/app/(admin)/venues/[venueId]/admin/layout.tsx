'use client';

import { useParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { AdminShell } from '../../../../../components/admin/admin-shell.tsx';

export default function AdminLayout({ children }: { readonly children: ReactNode }) {
  const { venueId } = useParams<{ venueId: string }>();
  return <AdminShell venueId={venueId}>{children}</AdminShell>;
}
