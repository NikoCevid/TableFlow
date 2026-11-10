import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'danger' | 'warning' | 'accent' | 'info' | 'violet';

/** A pill with a word in it; `dot` puts a small dot before the word (the word says it all). */
export function Badge({
  tone = 'neutral',
  dot = false,
  children,
}: {
  tone?: BadgeTone;
  dot?: boolean;
  children: ReactNode;
}) {
  return (
    <span
      className={['tf-badge', `tf-badge--${tone}`, dot ? 'tf-badge--dot' : ''].join(' ').trim()}
    >
      {children}
    </span>
  );
}
