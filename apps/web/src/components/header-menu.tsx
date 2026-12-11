'use client';

import { Icon } from '@tableflow/ui';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';

export interface HeaderMenuOption<Key extends string> {
  readonly key: Key;
  readonly label: string;
  /** The language the label is written in, when it is not the page's. */
  readonly lang?: string;
  readonly mark: ReactNode;
  readonly current: boolean;
}

/**
 * A small choice in a header (the language, the theme): a button and a list
 * under it. Closes on a choice, a tap outside, Escape and when the focus leaves.
 */
export function HeaderMenu<Key extends string>({
  className,
  title,
  buttonLabel,
  mark,
  busy,
  options,
  onChoose,
  children,
}: {
  readonly className?: string;
  /** Name of the list. */
  readonly title: string;
  /** Name of the button: what it changes and what is chosen now. */
  readonly buttonLabel: string;
  /** What the button shows. */
  readonly mark: ReactNode;
  readonly busy?: boolean;
  readonly options: readonly HeaderMenuOption<Key>[];
  readonly onChoose: (key: Key) => void;
  readonly children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && root.current?.contains(event.target) !== true) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
    };
  }, [open]);

  return (
    <div
      ref={root}
      className={className === undefined ? 'language' : `language ${className}`}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
      onBlur={(event) => {
        // Tab past the last choice closes the list; a tap outside is caught above.
        if (event.relatedTarget !== null && !event.currentTarget.contains(event.relatedTarget)) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className="language__button"
        aria-label={buttonLabel}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-busy={busy}
        onClick={() => {
          setOpen((shown) => !shown);
        }}
      >
        {mark}
      </button>
      {open ? (
        <ul id={listId} className="language__list" aria-label={title}>
          {options.map((option) => (
            <li key={option.key}>
              <button
                type="button"
                lang={option.lang}
                aria-current={option.current ? 'true' : undefined}
                onClick={() => {
                  setOpen(false);
                  button.current?.focus();
                  onChoose(option.key);
                }}
              >
                {option.mark}
                <span>{option.label}</span>
                {option.current ? <Icon name="check" size={18} /> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {children}
    </div>
  );
}
