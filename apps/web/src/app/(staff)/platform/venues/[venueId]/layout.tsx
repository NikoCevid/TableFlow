'use client';

import { useParams } from 'next/navigation';
import type { ReactNode } from 'react';
import { WorkspaceShell } from '../../../../../components/platform/workspace-shell.tsx';

export default function WorkspaceLayout({ children }: { readonly children: ReactNode }) {
  const { venueId } = useParams<{ venueId: string }>();
  return <WorkspaceShell venueId={venueId}>{children}</WorkspaceShell>;
}
