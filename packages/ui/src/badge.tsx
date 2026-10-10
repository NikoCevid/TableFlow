import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'danger' | 'warning' | 'accent';

export function Badge({ tone = 'neutral', children }: { tone?: BadgeTone; children: ReactNode }) {
  return (
    <span className={tone === 'neutral' ? 'tf-badge' : `tf-badge tf-badge--${tone}`}>
      {children}
    </span>
  );
}
