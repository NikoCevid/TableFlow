'use client';

import { Alert, Button, TextField } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { useFieldError } from '../../../components/admin/use-field-error.ts';
import { useErrorText } from '../../../components/error-text.tsx';
import { useFragmentToken } from '../../../lib/account/fragment-token.ts';
import { newPasswordErrors } from '../../../lib/account/password.ts';
import type { FieldErrors } from '../../../lib/admin/form.ts';
import { api, call } from '../../../lib/api.ts';
import { formText } from '../../../lib/form.ts';
import { ROUTES } from '../../../lib/navigation.ts';
import { LanguageMenu } from '../../../components/language-menu.tsx';
import { LegalLinks } from '../../../components/legal/legal-links.tsx';

export default function ResetPasswordPage() {
  const t = useTranslations('account');
  const tc = useTranslations('common');
  const errorText = useErrorText();
  const token = useFragmentToken();
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (typeof token !== 'string') return;
    const form = new FormData(event.currentTarget);
    const password = formText(form, 'newPassword');
    // Checked before sending: a weak password must not use up the link.
    const problems = newPasswordErrors(password, formText(form, 'confirm'));
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    setError(null);
    setBusy(true);
    try {
      await call(
        api().POST('/api/v1/auth/password/reset', { body: { token, newPassword: password } }),
      );
      setDone(true);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main id="content" className="auth-page">
      <LanguageMenu owner="signed-out" />
      <form
        method="post"
        className="tf-card auth-card tf-stack"
        onSubmit={(e) => void submit(e)}
        noValidate
      >
        <h1>{t('resetTitle')}</h1>
        {token === undefined ? <p role="status">{tc('loading')}</p> : null}
        {token === null ? (
          <Alert tone="warning" live="alert">
            {t('noToken')}
          </Alert>
        ) : null}
        {done ? (
          <Alert tone="success" live="status">
            {t('resetDone')}
          </Alert>
        ) : null}
        {typeof token === 'string' && !done ? (
          <>
            {error === null ? null : (
              <Alert tone="danger" live="alert">
                {errorText(error)}
              </Alert>
            )}
            <TextField
              label={t('new')}
              hint={t('newHint')}
              name="newPassword"
              type="password"
              autoComplete="new-password"
              required
              error={fieldError('newPassword')}
            />
            <TextField
              label={t('confirm')}
              name="confirm"
              type="password"
              autoComplete="new-password"
              required
              error={fieldError('confirm')}
            />
            <Button type="submit" block busy={busy}>
              {t('reset')}
            </Button>
          </>
        ) : null}
        <p>
          <Link href={ROUTES.login}>{t('toLogin')}</Link>
        </p>
      </form>
      <LegalLinks />
    </main>
  );
}
