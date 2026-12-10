'use client';

import { Alert, Button, TextField } from '@tableflow/ui';
import { forgotPasswordSchema } from '@tableflow/validation';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { useFieldError } from '../../../components/admin/use-field-error.ts';
import { useErrorText } from '../../../components/error-text.tsx';
import { type FieldErrors, check } from '../../../lib/admin/form.ts';
import { api, call } from '../../../lib/api.ts';
import { formText } from '../../../lib/form.ts';
import { ROUTES } from '../../../lib/navigation.ts';
import { LanguageMenu } from '../../../components/language-menu.tsx';
import { LegalLinks } from '../../../components/legal/legal-links.tsx';

/** Always the same answer, whether or not the account exists (no enumeration). */
export default function ForgotPasswordPage() {
  const t = useTranslations('account');
  const errorText = useErrorText();
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const checked = check(forgotPasswordSchema, {
      email: formText(new FormData(event.currentTarget), 'email').trim(),
    });
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    setError(null);
    setBusy(true);
    try {
      await call(api().POST('/api/v1/auth/password/forgot', { body: checked.data }));
      setSent(true);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main id="content" className="auth-page">
      <LanguageMenu owner="signed-out" />
      <form className="tf-card auth-card tf-stack" onSubmit={(e) => void submit(e)} noValidate>
        <h1>{t('forgotTitle')}</h1>
        {sent ? (
          <Alert tone="success" live="status">
            {t('forgotSent')}
          </Alert>
        ) : (
          <>
            <p>{t('forgotIntro')}</p>
            {error === null ? null : (
              <Alert tone="danger" live="alert">
                {errorText(error)}
              </Alert>
            )}
            <TextField
              label={t('email')}
              name="email"
              type="email"
              autoComplete="username"
              inputMode="email"
              required
              autoFocus
              error={fieldError('email')}
            />
            <Button type="submit" block busy={busy}>
              {t('send')}
            </Button>
          </>
        )}
        <p>
          <Link href={ROUTES.login}>{t('toLogin')}</Link>
        </p>
      </form>
      <LegalLinks />
    </main>
  );
}
