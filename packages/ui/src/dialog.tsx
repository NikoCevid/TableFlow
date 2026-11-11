import { type ReactNode, useEffect, useId, useRef } from 'react';
import { IconButton } from './icon.tsx';

export interface DialogProps {
  readonly open: boolean;
  readonly title: string;
  /** Escape, the browser's own close, a cancel button, the X or a tap outside. */
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly actions?: ReactNode;
  /** An X in the top right corner, with this name; a tap outside closes too. */
  readonly closeLabel?: string;
  /**
   * Focus goes to the title, not the first field: on a touch screen a focused
   * field would bring up the keyboard over what the dialog shows.
   */
  readonly focusTitle?: boolean;
  /**
   * `sheet`: over the whole screen on a phone (a bottom sheet to the edges),
   * its content scrolling between the title and the actions, which stay in
   * reach. `media` goes above the title (a product's picture).
   */
  readonly variant?: 'default' | 'sheet';
  readonly media?: ReactNode;
  readonly className?: string;
}

/**
 * A modal dialog on the native `<dialog>` element: the browser traps focus,
 * makes the rest of the page inert, closes on Escape and returns focus to
 * where it was.
 */
export function Dialog({
  open,
  title,
  onClose,
  children,
  actions,
  closeLabel,
  focusTitle = false,
  variant = 'default',
  media,
  className,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Whether the PAGE wants the dialog open. Closing it because the page said
  // so also fires the native `close` event; that is not the user closing it,
  // so it must not call onClose (which could undo what the page just did).
  const wanted = useRef(open);
  const titleId = useId();

  useEffect(() => {
    wanted.current = open;
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) {
      // The dialog's own focusing step takes an element marked autofocus first.
      if (focusTitle) heading.current?.setAttribute('autofocus', '');
      else heading.current?.removeAttribute('autofocus');
      dialog.showModal();
    }
    if (!open && dialog.open) dialog.close();
  }, [open, focusTitle]);

  return (
    <dialog
      ref={ref}
      className={['tf-dialog', variant === 'sheet' ? 'tf-dialog--sheet' : '', className]
        .filter(Boolean)
        .join(' ')}
      aria-labelledby={titleId}
      onClose={() => {
        if (wanted.current) onClose();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        // A tap on the backdrop: outside the dialog's box (its padding is inside).
        if (closeLabel === undefined || event.target !== ref.current) return;
        const box = ref.current.getBoundingClientRect();
        const outside =
          event.clientX < box.left ||
          event.clientX > box.right ||
          event.clientY < box.top ||
          event.clientY > box.bottom;
        if (outside) onClose();
      }}
    >
      {open ? (
        <>
          {media === undefined ? null : <div className="tf-dialog__media">{media}</div>}
          <div className="tf-dialog__head">
            <h2 className="tf-dialog__title" id={titleId} ref={heading} tabIndex={-1}>
              {title}
            </h2>
            {closeLabel === undefined ? null : (
              <IconButton icon="close" label={closeLabel} iconOnly onClick={onClose} />
            )}
          </div>
          {variant === 'sheet' ? <div className="tf-dialog__body">{children}</div> : children}
          {actions === undefined ? null : <div className="tf-dialog__actions">{actions}</div>}
        </>
      ) : null}
    </dialog>
  );
}
