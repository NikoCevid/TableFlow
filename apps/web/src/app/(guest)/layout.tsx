'use client';

import type { ReactNode } from 'react';
import { GuestProvider } from '../../lib/guest/guest-context.tsx';

export default function GuestLayout({ children }: { readonly children: ReactNode }) {
  return <GuestProvider>{children}</GuestProvider>;
}
