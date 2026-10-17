import { type ReactNode, useEffect, useId, useRef } from 'react';

export interface DialogProps {
  readonly open: boolean;
  readonly title: string;
  /** Escape, the browser's own close, or a cancel button. */
  readonly onClose: () => void;
  readonly children: ReactNode;
  readonly actions: ReactNode;
}

/**
 * A modal dialog on the native `<dialog>` element: the browser traps focus,
 * makes the rest of the page inert, closes on Escape and returns focus to
 * where it was.
 */
export function Dialog({ open, title, onClose, children, actions }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  // Whether the PAGE wants the dialog open. Closing it because the page said
  // so also fires the native `close` event; that is not the user closing it,
  // so it must not call onClose (which could undo what the page just did).
  const wanted = useRef(open);
  const titleId = useId();

  useEffect(() => {
    wanted.current = open;
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="tf-dialog"
      aria-labelledby={titleId}
      onClose={() => {
        if (wanted.current) onClose();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      {open ? (
        <>
          <h2 className="tf-dialog__title" id={titleId}>
            {title}
          </h2>
          {children}
          <div className="tf-dialog__actions">{actions}</div>
        </>
      ) : null}
    </dialog>
  );
}
