'use client';

import { requiresReasonText } from '@tableflow/shared';
import { CANCEL_REASON_CODES, type CancelReasonCode } from '@tableflow/types';
import { Button, Dialog, TextAreaField } from '@tableflow/ui';
import { cancelReasonSchema } from '@tableflow/validation';
import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import type { StaffOrder } from '../../lib/api.ts';
import type { CancelChoice } from '../../lib/cancel-choice.ts';

export type { CancelChoice } from '../../lib/cancel-choice.ts';
export { cancelTransitionBody } from '../../lib/cancel-choice.ts';

/** The codes in the order the waiter reads them: "Drugo" last. */
const CHOICES: readonly CancelReasonCode[] = [
  ...CANCEL_REASON_CODES.filter((code) => code !== 'OTHER'),
  'OTHER',
];

/**
 * Confirmation before cancelling (or rejecting) an order. The waiter picks
 * what the guest will read (always required) and may add a note only staff
 * see; that note is required when the order was already accepted (A-04) and
 * with "Drugo" (A-201). The server enforces the same rules and decides who
 * may cancel.
 */
export function CancelDialog({
  order,
  busy,
  onConfirm,
  onClose,
}: {
  readonly order: StaffOrder | null;
  readonly busy: boolean;
  readonly onConfirm: (order: StaffOrder, choice: CancelChoice) => void;
  readonly onClose: () => void;
}) {
  const t = useTranslations('board');
  const tc = useTranslations('cancelReason');
  const name = useId();
  const [code, setCode] = useState<CancelReasonCode | null>(null);
  const [reason, setReason] = useState('');
  const [codeError, setCodeError] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const rejecting = order?.status === 'PENDING';
  const required = order !== null && requiresReasonText(order.status, 'CANCELLED', code);

  const close = () => {
    setCode(null);
    setReason('');
    setCodeError(undefined);
    setError(undefined);
    onClose();
  };

  const confirm = () => {
    if (order === null) return;
    const text = reason.trim();
    let ok = true;
    if (code === null) {
      setCodeError(t('cancelCodeRequired'));
      ok = false;
    }
    if (text === '' && required) {
      setError(code === 'OTHER' ? t('cancelReasonOtherRequired') : t('cancelReasonRequired'));
      ok = false;
    } else if (text !== '' && !cancelReasonSchema.safeParse(text).success) {
      setError(t('cancelReasonInvalid'));
      ok = false;
    }
    if (!ok || code === null) return;
    onConfirm(order, { reasonCode: code, reason: text === '' ? undefined : text });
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
        <fieldset
          className="choice-group"
          aria-describedby={codeError === undefined ? undefined : `${name}-error`}
        >
          <legend>{t('cancelCodeLegend')}</legend>
          {CHOICES.map((option) => (
            <label key={option} className="choice">
              <input
                type="radio"
                name={name}
                value={option}
                checked={code === option}
                required
                onChange={() => {
                  setCode(option);
                  setCodeError(undefined);
                  setError(undefined);
                }}
              />
              {option === 'OTHER'
                ? t('cancelCodeOther', { guest: tc('OTHER') })
                : option === 'NOBODY_AT_TABLE'
                  ? t('cancelCodeNobody')
                  : tc(option)}
            </label>
          ))}
          {codeError === undefined ? null : (
            <p id={`${name}-error`} className="tf-field__error" role="alert">
              {codeError}
            </p>
          )}
        </fieldset>
        <TextAreaField
          label={t('cancelReasonLabel')}
          hint={
            required
              ? code === 'OTHER'
                ? t('cancelReasonOtherRequired')
                : t('cancelReasonRequired')
              : undefined
          }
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
