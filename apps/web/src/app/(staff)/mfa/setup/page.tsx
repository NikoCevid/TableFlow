'use client';

import { ApiError } from '@tableflow/api-client';
import { Alert, Button, TextField } from '@tableflow/ui';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import QRCode from 'qrcode';
import { type SubmitEvent, Suspense, useState } from 'react';
import { useErrorText } from '../../../../components/error-text.tsx';
import { type MfaEnrollment, api, call } from '../../../../lib/api.ts';
import { formText } from '../../../../lib/form.ts';
import { ROUTES, safeNextPath } from '../../../../lib/navigation.ts';
import { signInAgain } from '../../../../lib/use-staff-session.ts';
import { LanguageMenu } from '../../../../components/language-menu.tsx';

export default function MfaSetupPage() {
  return (
    <Suspense>
      <MfaSetup />
    </Suspense>
  );
}

type Stage =
  | { readonly kind: 'intro' }
  | { readonly kind: 'scan'; readonly enrollment: MfaEnrollment; readonly qr: string }
  | { readonly kind: 'codes'; readonly codes: readonly string[] };

/**
 * Enrolment of the second factor. Started by a click, not on page load: a
 * second start replaces the secret, so a reload or a double render must not
 * silently invalidate the code the user is scanning.
 */
function MfaSetup() {
  const t = useTranslations();
  const errorText = useErrorText();
  const router = useRouter();
  const pathname = usePathname();
  const next = useSearchParams().get('next');
  const [stage, setStage] = useState<Stage>({ kind: 'intro' });
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);

  function fail(failure: unknown) {
    if (failure instanceof ApiError && failure.code === 'UNAUTHENTICATED') {
      router.replace(signInAgain(pathname));
      return;
    }
    setError(failure);
    setBusy(false);
  }

  async function start() {
    setBusy(true);
    setError(null);
    try {
      const enrollment = await call(api().POST('/api/v1/auth/mfa/enroll/start'));
      const qr = await QRCode.toDataURL(enrollment.otpauthUri, {
        errorCorrectionLevel: 'M',
        margin: 2,
        width: 240,
      });
      setStage({ kind: 'scan', enrollment, qr });
      setBusy(false);
    } catch (failure) {
      fail(failure);
    }
  }

  async function confirm(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = formText(new FormData(event.currentTarget), 'code').trim();
    setBusy(true);
    setError(null);
    try {
      const result = await call(api().POST('/api/v1/auth/mfa/enroll/confirm', { body: { code } }));
      setStage({ kind: 'codes', codes: result.recoveryCodes });
      setBusy(false);
    } catch (failure) {
      fail(failure);
    }
  }

  return (
    <main id="content" className="auth-page">
      <LanguageMenu owner="account" />
      <div className="tf-card auth-card tf-stack">
        <h1>{stage.kind === 'codes' ? t('mfa.recoveryTitle') : t('mfa.setupTitle')}</h1>
        {error === null ? null : (
          <Alert tone="danger" live="alert">
            {errorText(error)}
          </Alert>
        )}
        {stage.kind === 'intro' ? (
          <>
            <p>{t('mfa.setupIntro')}</p>
            <Button block busy={busy} onClick={() => void start()}>
              {t('mfa.setupStart')}
            </Button>
          </>
        ) : null}
        {stage.kind === 'scan' ? (
          <form method="post" className="tf-stack" onSubmit={(e) => void confirm(e)} noValidate>
            <p>{t('mfa.scan')}</p>
            <div className="qr-box">
              {/* A data: URL made in the browser; nothing is sent anywhere. */}
              <img src={stage.qr} width={240} height={240} alt={t('mfa.qrAlt')} />
            </div>
            <p>
              {t('mfa.manual')}{' '}
              <code className="secret" data-testid="mfa-secret">
                {stage.enrollment.secret}
              </code>
            </p>
            <TextField
              label={t('mfa.code')}
              name="code"
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              autoComplete="one-time-code"
              required
            />
            <Button type="submit" block busy={busy}>
              {t('mfa.confirm')}
            </Button>
          </form>
        ) : null}
        {stage.kind === 'codes' ? (
          <>
            <Alert tone="warning">{t('mfa.recoveryIntro')}</Alert>
            <ol className="recovery-codes" data-testid="recovery-codes">
              {stage.codes.map((code) => (
                <li key={code}>{code}</li>
              ))}
            </ol>
            <label>
              <input
                type="checkbox"
                checked={saved}
                onChange={(e) => {
                  setSaved(e.currentTarget.checked);
                }}
              />{' '}
              {t('mfa.recoverySaved')}
            </label>
            <Button
              block
              disabled={!saved}
              onClick={() => {
                router.replace(safeNextPath(next) ?? ROUTES.venues);
              }}
            >
              {t('mfa.continue')}
            </Button>
          </>
        ) : null}
      </div>
    </main>
  );
}
