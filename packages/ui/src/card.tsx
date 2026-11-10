import type { HTMLAttributes, ReactNode } from 'react';
import { Icon, type IconName } from './icon.tsx';

/** A white surface with a thin edge and room inside. */
export function Card({
  tone = 'plain',
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & {
  /** `sand` for summaries and side notes; `highlight` for what needs attention now. */
  readonly tone?: 'plain' | 'sand' | 'highlight';
  readonly children: ReactNode;
}) {
  return (
    <div
      {...rest}
      className={['tf-card', tone === 'plain' ? '' : `tf-card--${tone}`, className]
        .filter(Boolean)
        .join(' ')}
    >
      {children}
    </div>
  );
}

/** A count with its name and an optional line under it (the board's and overview's counters). */
export function StatCard({
  label,
  value,
  hint,
  icon,
  tone = 'plain',
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, 'children'> & {
  readonly label: string;
  readonly value: ReactNode;
  readonly hint?: ReactNode;
  readonly icon?: IconName;
  /** `attention` colours the hint and the icon amber (the value stays in words). */
  readonly tone?: 'plain' | 'attention';
}) {
  return (
    <div {...rest} className={`tf-stat tf-stat--${tone}`}>
      {icon === undefined ? null : (
        <span className="tf-stat__icon">
          <Icon name={icon} />
        </span>
      )}
      <span className="tf-stat__text">
        <span className="tf-stat__label">{label}</span>
        {hint === undefined ? null : <span className="tf-stat__hint">{hint}</span>}
      </span>
      <span className="tf-stat__value">{value}</span>
    </div>
  );
}
