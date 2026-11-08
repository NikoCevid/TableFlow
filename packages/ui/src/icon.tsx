import type { ReactNode } from 'react';
import { Button, type ButtonProps } from './button.tsx';

/** Our own line icons, 24×24, drawn in the current colour. */
export type IconName =
  | 'undo'
  | 'redo'
  | 'zoom-in'
  | 'zoom-out'
  | 'fit'
  | 'left'
  | 'right'
  | 'close'
  | 'check'
  | 'bell'
  | 'bell-off'
  | 'refresh'
  | 'plan'
  | 'list'
  | 'offer';

const PATHS: Record<IconName, string> = {
  undo: 'M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11',
  redo: 'm15 14 5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13',
  'zoom-in': 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM21 21l-5-5M11 8v6M8 11h6',
  'zoom-out': 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM21 21l-5-5M8 11h6',
  fit: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5',
  left: 'M15 18l-6-6 6-6',
  right: 'm9 18 6-6-6-6',
  close: 'M18 6 6 18M6 6l12 12',
  check: 'M20 6 9 17l-5-5',
  bell: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0',
  'bell-off':
    'M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7M10.3 21a1.94 1.94 0 0 0 3.4 0M2 2l20 20',
  refresh: 'M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5',
  plan: 'M3 3h18v18H3zM3 12h8M11 3v18M15 15h2',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  offer: 'M4 4h16v4H4zM6 8v12h12V8M10 12h4',
};

export function Icon({ name, size = 20 }: { readonly name: IconName; readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className="tf-icon"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}

export interface IconButtonProps extends Omit<ButtonProps, 'children'> {
  readonly icon: IconName;
  /** The name of the action: written next to the icon, its tooltip and accessible name. */
  readonly label: string;
  /** Only the icon on screen; the label stays the accessible name and the tooltip. */
  readonly iconOnly?: boolean;
  readonly children?: ReactNode;
}

/** A button with an icon and its name, at least 44×44 px. */
export function IconButton({
  icon,
  label,
  iconOnly = false,
  variant = 'ghost',
  className,
  children,
  ...rest
}: IconButtonProps) {
  return (
    <Button
      {...rest}
      variant={variant}
      title={label}
      aria-label={iconOnly ? label : undefined}
      className={['tf-icon-button', className].filter(Boolean).join(' ')}
    >
      <Icon name={icon} />
      {iconOnly ? null : <span className="tf-icon-button__label">{label}</span>}
      {children}
    </Button>
  );
}
