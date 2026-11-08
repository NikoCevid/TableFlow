import type { ReactNode } from 'react';
import { IconButton } from './icon.tsx';

export type AlertTone = 'info' | 'warning' | 'danger' | 'success';

export interface AlertProps {
  readonly tone?: AlertTone;
  readonly children: ReactNode;
  /** `alert` interrupts the screen reader; `status` waits its turn. */
  readonly live?: 'alert' | 'status' | 'none';
  readonly className?: string;
  /** An X that closes it, with this name: it stays until the user closes it. */
  readonly closeLabel?: string;
  readonly onClose?: () => void;
}

export function Alert({
  tone = 'info',
  children,
  live = 'status',
  className,
  closeLabel,
  onClose,
}: AlertProps) {
  const closable = closeLabel !== undefined && onClose !== undefined;
  return (
    <div
      className={['tf-alert', `tf-alert--${tone}`, closable ? 'tf-alert--closable' : '', className]
        .filter(Boolean)
        .join(' ')}
      role={live === 'none' ? undefined : live}
    >
      {closable ? <div className="tf-alert__body">{children}</div> : children}
      {closable ? <IconButton icon="close" label={closeLabel} iconOnly onClick={onClose} /> : null}
    </div>
  );
}

/**
 * A short message that floats over the page and goes by itself: it moves
 * nothing. The live region is always there, so screen readers hear each text.
 */
export function Toast({ message }: { readonly message: string | null }) {
  return (
    <div className="tf-toast-region" role="status" aria-live="polite" aria-atomic="true">
      {message === null ? null : <div className="tf-toast">{message}</div>}
    </div>
  );
}
