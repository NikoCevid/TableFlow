'use client';

import { Alert, Button, TextField } from '@tableflow/ui';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, Suspense, useEffect, useRef, useState } from 'react';
import { useErrorText } from '../../../components/error-text.tsx';
import { api, call } from '../../../lib/api.ts';
import { formText } from '../../../lib/form.ts';
import { ROUTES, homeFor, routeForStep, stepFor } from '../../../lib/navigation.ts';
import { LanguageMenu } from '../../../components/language-menu.tsx';
import { LegalLinks } from '../../../components/legal/legal-links.tsx';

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
  // A-213: someone already signed in who lands here (a bookmark, the address
  // bar's suggestion "/login?next=/venues", the back button) goes on at once.
  // The form shows only when the server says there is no session.
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    let cancelled = false;
    call(api().GET('/api/v1/auth/me')).then(
      (me) => {
        if (!cancelled) router.replace(routeForStep(stepFor(me), next, homeFor(me)));
      },
      () => {
        if (!cancelled) setChecking(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [router, next]);

  // The form is ready: its first field takes the focus, unless the person has
  // put it somewhere meanwhile. Taking it from the language menu closed the
  // menu under their finger (A-224 D).
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (checking) return;
    const focused = document.activeElement;
    if (focused !== null && focused !== document.body) return;
    formRef.current?.querySelector<HTMLInputElement>('input[name="email"]')?.focus();
  }, [checking]);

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

  // While the session is checked the form is in the page but hidden, and only
  // where scripts run (globals.css, `@media (scripting: enabled)`): without
  // JavaScript the browser shows the form and posts it itself.
  return (
    <main
      id="content"
      className={checking ? 'auth-page auth-page--checking' : 'auth-page'}
      aria-busy={checking}
    >
      <LanguageMenu owner="signed-out" />
      {checking ? (
        <p className="muted auth-checking" role="status">
          {t('login.checking')}
        </p>
      ) : null}
      <form
        // Mounted again when the check ends: the field with `autoFocus` below
        // is only for the page without scripts.
        key={checking ? 'checking' : 'ready'}
        ref={formRef}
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
          autoFocus={checking}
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
      <LegalLinks />
    </main>
  );
}
