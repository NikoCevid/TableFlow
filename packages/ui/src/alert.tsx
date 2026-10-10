import type { ReactNode } from 'react';

export type AlertTone = 'info' | 'warning' | 'danger' | 'success';

export interface AlertProps {
  readonly tone?: AlertTone;
  readonly children: ReactNode;
  /** `alert` interrupts the screen reader; `status` waits its turn. */
  readonly live?: 'alert' | 'status' | 'none';
  readonly className?: string;
}

export function Alert({ tone = 'info', children, live = 'status', className }: AlertProps) {
  return (
    <div
      className={['tf-alert', `tf-alert--${tone}`, className].filter(Boolean).join(' ')}
      role={live === 'none' ? undefined : live}
    >
      {children}
    </div>
  );
}
