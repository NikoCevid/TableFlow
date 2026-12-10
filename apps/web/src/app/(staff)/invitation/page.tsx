'use client';

import { ApiError } from '@tableflow/api-client';
import { Alert, Button, TextField } from '@tableflow/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { useFieldError } from '../../../components/admin/use-field-error.ts';
import { useErrorText } from '../../../components/error-text.tsx';
import { useFragmentToken } from '../../../lib/account/fragment-token.ts';
import { newPasswordErrors } from '../../../lib/account/password.ts';
import { type FieldErrors, textOrNull } from '../../../lib/admin/form.ts';
import { useResource } from '../../../lib/admin/use-resource.ts';
import { type Me, api, call } from '../../../lib/api.ts';
import { formText } from '../../../lib/form.ts';
import { useFormat } from '../../../lib/use-format.ts';
import { DEFAULT_TIME_ZONE } from '../../../i18n/locales.ts';
import { ROUTES, routeForStep, stepFor } from '../../../lib/navigation.ts';
import { signOut } from '../../../lib/use-staff-session.ts';
import { LanguageMenu } from '../../../components/language-menu.tsx';
import { LegalLinks } from '../../../components/legal/legal-links.tsx';

/** Who is signed in on this browser (null: nobody). */
async function currentUser(): Promise<Me | null> {
  try {
    return await call(api().GET('/api/v1/auth/me'));
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.code === 'UNAUTHENTICATED' || error.code === 'SESSION_EXPIRED')
    ) {
      return null;
    }
    throw error;
  }
}

export default function InvitationPage() {
  const t = useTranslations('account');
  const tc = useTranslations('common');
  const errorText = useErrorText();
  const token = useFragmentToken();
  const { state, reload } = useResource(currentUser, []);

  return (
    <main id="content" className="auth-page">
      <LanguageMenu owner="signed-out" />
      <div className="tf-card auth-card tf-stack">
        <h1>{t('inviteTitle')}</h1>
        {typeof token === 'string' ? <InvitationSummary token={token} /> : null}
        {token === undefined || state.status === 'loading' ? (
          <p role="status">{tc('loading')}</p>
        ) : null}
        {token === null ? (
          <Alert tone="warning" live="alert">
            {t('noToken')}
          </Alert>
        ) : null}
        {state.status === 'error' ? (
          <Alert tone="danger" live="alert">
            {errorText(state.error)}
          </Alert>
        ) : null}
        {typeof token === 'string' && state.status === 'ready' ? (
          state.value === null ? (
            <NewAccount token={token} />
          ) : (
            <ExistingAccount token={token} me={state.value} onSignedOut={reload} />
          )
        ) : null}
      </div>
      <LegalLinks />
    </main>
  );
}

/**
 * What the invitation is for, before anything is typed: the venue's name, the
 * role and until when (the server reveals nothing else about the venue).
 */
function InvitationSummary({ token }: { readonly token: string }) {
  const { displayDateTime } = useFormat();
  const t = useTranslations();
  const errorText = useErrorText();
  const { state } = useResource(
    () => call(api().POST('/api/v1/auth/invitations/preview', { body: { token } })),
    [token],
  );
  if (state.status === 'loading') return null;
  if (state.status === 'error') {
    return (
      <Alert tone="danger" live="alert">
        {errorText(state.error)}
      </Alert>
    );
  }
  return (
    <p className="invitation-summary" data-testid="invitation-summary">
      {t('account.inviteSummary', {
        venue: state.value.venueName,
        role: state.value.roles.map((role) => t(`venues.role.${role}`)).join(', '),
        time: displayDateTime(state.value.expiresAt, DEFAULT_TIME_ZONE),
      })}
    </p>
  );
}

function NewAccount({ token }: { readonly token: string }) {
  const t = useTranslations('account');
  const errorText = useErrorText();
  const router = useRouter();
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = textOrNull(formText(form, 'name'));
    const password = formText(form, 'password');
    const problems: FieldErrors = {
      ...newPasswordErrors(password, formText(form, 'confirm'), undefined, 'password'),
      ...(name === null ? { name: 'required' } : {}),
    };
    setErrors(problems);
    if (Object.keys(problems).length > 0 || name === null) return;
    setError(null);
    setBusy(true);
    try {
      const me = await call(
        api().POST('/api/v1/auth/invitations/accept', { body: { token, name, password } }),
      );
      // A manager or owner sets up the second factor next.
      router.replace(routeForStep(stepFor(me), ROUTES.venues));
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  }

  const exists = error instanceof ApiError && error.code === 'USER_EXISTS';
  return (
    <form method="post" className="tf-stack" onSubmit={(e) => void submit(e)} noValidate>
      <p>{t('inviteIntro')}</p>
      {error === null ? null : (
        <Alert tone="danger" live="alert">
          {exists ? t('inviteHasAccount') : errorText(error)}
        </Alert>
      )}
      <TextField
        label={t('inviteName')}
        name="name"
        autoComplete="name"
        required
        error={fieldError('name')}
      />
      <TextField
        label={t('new')}
        hint={t('newHint')}
        name="password"
        type="password"
        autoComplete="new-password"
        required
        error={fieldError('password')}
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
        {t('inviteAccept')}
      </Button>
      <p className="muted">{t('inviteHasAccount')}</p>
      <p>
        <Link href={ROUTES.login}>{t('toLogin')}</Link>
      </p>
    </form>
  );
}

function ExistingAccount({
  token,
  me,
  onSignedOut,
}: {
  readonly token: string;
  readonly me: Me;
  readonly onSignedOut: () => void;
}) {
  const t = useTranslations('account');
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const step = stepFor(me);

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      await call(api().POST('/api/v1/auth/invitations/accept-existing', { body: { token } }));
      setDone(true);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const signOutHere = () => {
    setError(null);
    signOut(() => {
      onSignedOut();
    }).catch(setError);
  };

  if (done) {
    return (
      <div className="tf-stack">
        <Alert tone="success" live="status">
          {t('inviteDone')}
        </Alert>
        <Link className="tf-button tf-button--primary" href={ROUTES.venues}>
          {t('toVenues')}
        </Link>
      </div>
    );
  }
  return (
    <div className="tf-stack">
      <p>{t('inviteSignedIn', { email: me.user.email })}</p>
      {error === null ? null : (
        <Alert tone="danger" live="alert">
          {errorText(error)}
        </Alert>
      )}
      {step === 'ready' ? (
        <Button block busy={busy} onClick={() => void accept()}>
          {t('inviteAccept')}
        </Button>
      ) : (
        <Alert tone="warning">{t('inviteFinishSignIn')}</Alert>
      )}
      <Button variant="secondary" block onClick={signOutHere}>
        {t('inviteOther')}
      </Button>
    </div>
  );
}
