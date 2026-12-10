'use client';

import { useTranslations } from 'next-intl';
import { type Ref, useId } from 'react';

/**
 * The tick before a picture is uploaded (A-218): whoever uploads it confirms
 * the right to use it. Each picture is confirmed on its own (the tick is gone
 * after an upload); the server refuses an upload without it and records who
 * confirmed.
 */
export function RightsCheck({
  checked,
  missing,
  inputRef,
  onChange,
}: {
  readonly checked: boolean;
  /** A picture was chosen without the tick: said here, at the tick. */
  readonly missing: boolean;
  readonly inputRef: Ref<HTMLInputElement>;
  readonly onChange: (checked: boolean) => void;
}) {
  const t = useTranslations('admin.menu');
  const errorId = useId();
  return (
    <div className="rights-check" data-testid="rights-check">
      <label className="checkbox">
        <input
          ref={inputRef}
          type="checkbox"
          checked={checked}
          aria-invalid={missing}
          aria-describedby={missing ? errorId : undefined}
          onChange={(event) => {
            onChange(event.currentTarget.checked);
          }}
        />
        <span>{t('rightsConfirm')}</span>
      </label>
      {missing ? (
        <p id={errorId} className="tf-field__error" role="alert">
          {t('rightsMissing')}
        </p>
      ) : null}
    </div>
  );
}
