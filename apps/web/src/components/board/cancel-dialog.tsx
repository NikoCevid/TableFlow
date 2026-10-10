'use client';

import { requiresReason } from '@tableflow/shared';
import { Button, Dialog, TextAreaField } from '@tableflow/ui';
import { cancelReasonSchema } from '@tableflow/validation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import type { StaffOrder } from '../../lib/api.ts';

/**
 * Confirmation before cancelling (or rejecting) an order. A reason is
 * required when the order was already started; the server enforces the same
 * rule and decides who may cancel.
 */
export function CancelDialog({
  order,
  busy,
  onConfirm,
  onClose,
}: {
  readonly order: StaffOrder | null;
  readonly busy: boolean;
  readonly onConfirm: (order: StaffOrder, reason: string | undefined) => void;
  readonly onClose: () => void;
}) {
  const t = useTranslations('board');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  const rejecting = order?.status === 'PENDING';
  const required = order !== null && requiresReason(order.status, 'CANCELLED');

  const close = () => {
    setReason('');
    setError(undefined);
    onClose();
  };

  const confirm = () => {
    if (order === null) return;
    const text = reason.trim();
    if (text === '' && required) {
      setError(t('cancelReasonRequired'));
      return;
    }
    if (text !== '' && !cancelReasonSchema.safeParse(text).success) {
      setError(t('cancelReasonTooShort'));
      return;
    }
    onConfirm(order, text === '' ? undefined : text);
  };

  return (
    <Dialog
      open={order !== null}
      title={
        order === null
          ? ''
          : rejecting
            ? t('rejectTitle', { number: order.number })
            : t('cancelTitle', { number: order.number })
      }
      onClose={close}
      actions={
        <>
          <Button variant="secondary" onClick={close}>
            {t('keep')}
          </Button>
          <Button variant="danger" busy={busy} onClick={confirm}>
            {rejecting ? t('rejectConfirm') : t('cancelConfirm')}
          </Button>
        </>
      }
    >
      <div className="tf-stack">
        <p>{t('cancelBody')}</p>
        <TextAreaField
          label={t('cancelReasonLabel')}
          hint={required ? t('cancelReasonRequired') : undefined}
          value={reason}
          maxLength={500}
          required={required}
          error={error}
          onChange={(event) => {
            setReason(event.currentTarget.value);
            setError(undefined);
          }}
        />
      </div>
    </Dialog>
  );
}
