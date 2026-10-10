import { type InputHTMLAttributes, type TextareaHTMLAttributes, useId } from 'react';

interface FieldText {
  readonly label: string;
  readonly hint?: string;
  /** Already translated. Shown under the field and announced with it. */
  readonly error?: string | undefined;
}

function describedBy(hintId: string, errorId: string, hint?: string, error?: string) {
  const ids = [hint === undefined ? '' : hintId, error === undefined ? '' : errorId].filter(
    Boolean,
  );
  return ids.length === 0 ? undefined : ids.join(' ');
}

export function TextField({
  label,
  hint,
  error,
  id,
  ...input
}: FieldText & InputHTMLAttributes<HTMLInputElement>) {
  const generated = useId();
  const inputId = id ?? generated;
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  return (
    <div className="tf-field">
      <label className="tf-field__label" htmlFor={inputId}>
        {label}
      </label>
      {hint === undefined ? null : (
        <span className="tf-field__hint" id={hintId}>
          {hint}
        </span>
      )}
      <input
        {...input}
        id={inputId}
        className="tf-input"
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={describedBy(hintId, errorId, hint, error)}
      />
      {error === undefined ? null : (
        <span className="tf-field__error" id={errorId}>
          {error}
        </span>
      )}
    </div>
  );
}

export function TextAreaField({
  label,
  hint,
  error,
  id,
  ...input
}: FieldText & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const generated = useId();
  const inputId = id ?? generated;
  const hintId = `${inputId}-hint`;
  const errorId = `${inputId}-error`;
  return (
    <div className="tf-field">
      <label className="tf-field__label" htmlFor={inputId}>
        {label}
      </label>
      {hint === undefined ? null : (
        <span className="tf-field__hint" id={hintId}>
          {hint}
        </span>
      )}
      <textarea
        {...input}
        id={inputId}
        className="tf-input"
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={describedBy(hintId, errorId, hint, error)}
      />
      {error === undefined ? null : (
        <span className="tf-field__error" id={errorId}>
          {error}
        </span>
      )}
    </div>
  );
}
