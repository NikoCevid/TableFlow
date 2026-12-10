'use client';

import { Alert, Button, TextField } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { MfaSection } from '../../../components/account/mfa-section.tsx';
import { PlatformFrame } from '../../../components/platform/platform-frame.tsx';
import { useFieldError } from '../../../components/admin/use-field-error.ts';
import { useErrorText } from '../../../components/error-text.tsx';
import { newPasswordErrors } from '../../../lib/account/password.ts';
import type { FieldErrors } from '../../../lib/admin/form.ts';
import { api, call } from '../../../lib/api.ts';
import { formText } from '../../../lib/form.ts';
import { homeFor } from '../../../lib/navigation.ts';
import { useStaffSession } from '../../../lib/use-staff-session.ts';
import { LanguageMenu } from '../../../components/language-menu.tsx';

export default function AccountPage() {
  const t = useTranslations('account');
  const tc = useTranslations('common');
  const tn = useTranslations('nav');
  const errorText = useErrorText();
  const session = useStaffSession();
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);

  if (session.status !== 'ready') {
    return (
      <main id="content" className="auth-page">
        {session.status === 'error' ? (
          <Alert tone="danger" live="alert">
            {errorText(session.error)}
          </Alert>
        ) : (
          <p role="status">{tc('loading')}</p>
        )}
      </main>
    );
  }
  const email = session.me.user.email;
  const framed = session.me.user.isPlatformAdmin;

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const currentPassword = formText(form, 'currentPassword');
    const newPassword = formText(form, 'newPassword');
    const problems: FieldErrors = {
      ...(currentPassword === '' ? { currentPassword: 'required' } : {}),
      ...newPasswordErrors(newPassword, formText(form, 'confirm'), email),
    };
    setErrors(problems);
    setDone(false);
    if (Object.keys(problems).length > 0) return;
    setError(null);
    setBusy(true);
    try {
      await call(
        api().POST('/api/v1/auth/password/change', { body: { currentPassword, newPassword } }),
      );
      formElement.reset();
      setDone(true);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  const page = (
    <>
      <form
        method="post"
        className="tf-card auth-card tf-stack"
        onSubmit={(e) => void submit(e)}
        noValidate
      >
        {/* In the platform's frame the page title is the top bar's h1. */}
        {framed ? <h2>{t('title')}</h2> : <h1>{t('title')}</h1>}
        <p>
          {session.me.user.name} · {email}
        </p>
        <h2>{t('changePassword')}</h2>
        {done ? (
          <Alert tone="success" live="status">
            {t('changed')}
          </Alert>
        ) : null}
        {error === null ? null : (
          <Alert tone="danger" live="alert">
            {errorText(error)}
          </Alert>
        )}
        {/* Lets password managers attach the new password to the right account. */}
        <input type="hidden" name="username" autoComplete="username" value={email} readOnly />
        <TextField
          label={t('current')}
          name="currentPassword"
          type="password"
          autoComplete="current-password"
          required
          error={fieldError('currentPassword')}
        />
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
          {t('changePassword')}
        </Button>
        <p>
          <Link href={homeFor(session.me)}>{tn('venues')}</Link>
        </p>
      </form>
      <MfaSection me={session.me} />
    </>
  );
  // A-214, 7: a platform administrator keeps the platform's top bar here too.
  if (framed) {
    return (
      <PlatformFrame title={t('title')}>
        <div className="account-page account-page--framed">{page}</div>
      </PlatformFrame>
    );
  }
  return (
    <main id="content" className="auth-page account-page">
      <LanguageMenu owner="account" />
      {page}
    </main>
  );
}
