'use client';

import { Alert, Badge, Button, TextField } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import type { FieldErrors } from '../../lib/admin/form.ts';
import { type Me, api, call } from '../../lib/api.ts';
import { formText } from '../../lib/form.ts';
import { ROUTES, withNext } from '../../lib/navigation.ts';
import { useFieldError } from '../admin/use-field-error.ts';
import { useErrorText } from '../error-text.tsx';

/**
 * The second factor in "Moj račun" (A-192): required only of a platform
 * administrator, optional for everyone else, who turns it on (the usual
 * enrolment) or off (password and a current code; other devices sign out).
 */
export function MfaSection({ me }: { readonly me: Me }) {
  const t = useTranslations('account.mfa');
  const errorText = useErrorText();
  const [enrolled, setEnrolled] = useState(me.mfa.enrolled);
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function disable(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const password = formText(form, 'mfaPassword');
    const code = formText(form, 'mfaCode').trim();
    const problems: FieldErrors = {
      ...(password === '' ? { mfaPassword: 'required' } : {}),
      ...(/^[0-9]{6}$/.test(code) ? {} : { mfaCode: 'invalid' }),
    };
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    setError(null);
    setBusy(true);
    try {
      await call(api().POST('/api/v1/auth/mfa/disable', { body: { password, code } }));
      setEnrolled(false);
      setDone(true);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="tf-card auth-card tf-stack" aria-labelledby="mfa-title">
      <div className="account-mfa__head">
        <h2 id="mfa-title">{t('title')}</h2>
        <Badge tone={enrolled ? 'accent' : 'neutral'} dot>
          {enrolled ? t('stateOn') : t('stateOff')}
        </Badge>
      </div>
      {done ? (
        <Alert tone="success" live="status">
          {t('disabled')}
        </Alert>
      ) : null}
      {me.mfa.required ? (
        <p>{t('required')}</p>
      ) : enrolled ? (
        <form method="post" className="tf-stack" onSubmit={(e) => void disable(e)} noValidate>
          <p>{t('on')}</p>
          <p className="muted">{t('disableIntro')}</p>
          {error === null ? null : (
            <Alert tone="danger" live="alert">
              {errorText(error)}
            </Alert>
          )}
          <TextField
            label={t('password')}
            name="mfaPassword"
            type="password"
            autoComplete="current-password"
            required
            error={fieldError('mfaPassword')}
          />
          <TextField
            label={t('code')}
            name="mfaCode"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            required
            error={fieldError('mfaCode')}
          />
          <Button type="submit" variant="secondary" block busy={busy}>
            {t('disable')}
          </Button>
        </form>
      ) : (
        <>
          <p>{t('off')}</p>
          <Link
            className="tf-button tf-button--secondary tf-button--block"
            href={withNext(ROUTES.mfaSetup, ROUTES.account)}
          >
            {t('enable')}
          </Link>
        </>
      )}
    </section>
  );
}
