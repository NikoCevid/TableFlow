'use client';

import { Alert, Button, Dialog } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { useErrorText } from '../error-text.tsx';

/** Every destructive action asks first; the server decides whether it may happen. */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  busy,
  error,
  onConfirm,
  onClose,
  children,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly body: string;
  readonly confirmLabel: string;
  readonly busy: boolean;
  readonly error: unknown;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
  readonly children?: ReactNode;
}) {
  const t = useTranslations('common');
  const errorText = useErrorText();
  return (
    <Dialog
      open={open}
      title={title}
      onClose={onClose}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button variant="danger" busy={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="tf-stack">
        <p>{body}</p>
        {children}
        {error === null || error === undefined ? null : (
          <Alert tone="danger" live="alert">
            {errorText(error)}
          </Alert>
        )}
      </div>
    </Dialog>
  );
}
