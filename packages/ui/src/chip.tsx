import type { ButtonHTMLAttributes, ReactNode } from 'react';

/**
 * A pill to pick with (categories, filters, a view): pressed or not, said by
 * `aria-pressed`, not by colour alone (the pressed one is filled and bold).
 */
export function Chip({
  pressed,
  className,
  children,
  type = 'button',
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  readonly pressed?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <button
      {...rest}
      type={type}
      aria-pressed={pressed}
      className={['tf-chip', className].filter(Boolean).join(' ')}
    >
      {children}
    </button>
  );
}

/** Two to four views side by side, one pressed (e.g. "Tlocrt" | "Popis"). */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  /** The group's name for assistive technology ("Prikaz"). */
  readonly label: string;
  readonly options: readonly { readonly value: T; readonly label: ReactNode }[];
  readonly value: T;
  readonly onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="tf-segmented">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          className="tf-segmented__option"
          onClick={() => {
            onChange(option.value);
          }}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
