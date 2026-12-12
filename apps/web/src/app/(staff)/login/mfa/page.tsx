'use client';

import { ApiError } from '@tableflow/api-client';
import { Alert, Button, TextField } from '@tableflow/ui';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, Suspense, useEffect, useState } from 'react';
import { useErrorText } from '../../../../components/error-text.tsx';
import { api, call } from '../../../../lib/api.ts';
import { formText } from '../../../../lib/form.ts';
import { signInAgain } from '../../../../lib/use-staff-session.ts';
import {
  ROUTES,
  homeFor,
  routeForStep,
  safeNextPath,
  stepFor,
} from '../../../../lib/navigation.ts';
import { LanguageMenu } from '../../../../components/language-menu.tsx';
import { LegalLinks } from '../../../../components/legal/legal-links.tsx';

export default function MfaVerifyPage() {
  return (
    <Suspense>
      <MfaVerifyForm />
    </Suspense>
  );
}

function MfaVerifyForm() {
  const t = useTranslations();
  const errorText = useErrorText();
  const router = useRouter();
  const next = useSearchParams().get('next');
  const [recovery, setRecovery] = useState(false);
  // Where the user starts once verified: known from the session read below.
  const [home, setHome] = useState<string>(ROUTES.venues);

  // Only for a session that has a factor to verify: no session goes to sign
  // in, a missing factor to enrolment, a verified one straight on.
  useEffect(() => {
    let cancelled = false;
    call(api().GET('/api/v1/auth/me')).then(
      (me) => {
        if (cancelled) return;
        setHome(homeFor(me));
        const step = stepFor(me);
        if (step !== 'mfa-verify') router.replace(routeForStep(step, next, homeFor(me)));
      },
      (failure: unknown) => {
        if (cancelled) return;
        if (failure instanceof ApiError && failure.code === 'UNAUTHENTICATED') {
          router.replace(signInAgain(next));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [router, next]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = formText(new FormData(event.currentTarget), 'code').trim();
    setBusy(true);
    setError(null);
    try {
      await call(
        api().POST('/api/v1/auth/mfa/verify', {
          body: recovery ? { recoveryCode: value.toUpperCase() } : { code: value },
        }),
      );
      router.replace(safeNextPath(next) ?? home);
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  }

  return (
    <main id="content" className="auth-page">
      <LanguageMenu owner="account" />
      <form
        method="post"
        className="tf-card auth-card tf-stack"
        onSubmit={(e) => void submit(e)}
        noValidate
        key={recovery ? 'recovery' : 'totp'}
      >
        <h1>{t('mfa.verifyTitle')}</h1>
        <p>{t('mfa.verifyIntro')}</p>
        {error === null ? null : (
          <Alert tone="danger" live="alert">
            {errorText(error)}
          </Alert>
        )}
        {recovery ? (
          <TextField
            label={t('mfa.recoveryCode')}
            hint={t('mfa.recoveryHint')}
            name="code"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            required
            autoFocus
          />
        ) : (
          <TextField
            label={t('mfa.code')}
            name="code"
            inputMode="numeric"
            pattern="[0-9]{6}"
            maxLength={6}
            autoComplete="one-time-code"
            required
            autoFocus
          />
        )}
        <Button type="submit" block busy={busy}>
          {t('mfa.verify')}
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            setRecovery((value) => !value);
            setError(null);
          }}
        >
          {recovery ? t('mfa.useTotp') : t('mfa.useRecovery')}
        </Button>
      </form>
      <LegalLinks />
    </main>
  );
}
