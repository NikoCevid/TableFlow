'use client';

import { Alert, Button, TextField } from '@tableflow/ui';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, Suspense, useState } from 'react';
import { useErrorText } from '../../../components/error-text.tsx';
import { api, call } from '../../../lib/api.ts';
import { formText } from '../../../lib/form.ts';
import { ROUTES, homeFor, routeForStep, stepFor } from '../../../lib/navigation.ts';

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}

function LoginForm() {
  const t = useTranslations();
  const errorText = useErrorText();
  const router = useRouter();
  const next = useSearchParams().get('next');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      const me = await call(
        api().POST('/api/v1/auth/login', {
          body: { email: formText(form, 'email'), password: formText(form, 'password') },
        }),
      );
      router.replace(routeForStep(stepFor(me), next, homeFor(me)));
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  }

  return (
    <main id="content" className="auth-page">
      <form
        method="post"
        className="tf-card auth-card tf-stack"
        onSubmit={(e) => void submit(e)}
        noValidate
      >
        <h1>{t('login.title')}</h1>
        {error === null ? null : (
          <Alert tone="danger" live="alert">
            {errorText(error)}
          </Alert>
        )}
        <TextField
          label={t('login.email')}
          name="email"
          type="email"
          autoComplete="username"
          inputMode="email"
          required
          autoFocus
        />
        <TextField
          label={t('login.password')}
          name="password"
          type="password"
          autoComplete="current-password"
          required
        />
        <Button type="submit" block busy={busy}>
          {t('login.submit')}
        </Button>
        <p>
          <Link href={ROUTES.forgotPassword}>{t('account.forgotLink')}</Link>
        </p>
      </form>
    </main>
  );
}
