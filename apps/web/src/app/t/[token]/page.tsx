'use client';

import { ApiError } from '@tableflow/api-client';
import { Alert, Button } from '@tableflow/ui';
import { useParams, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useErrorText } from '../../../components/error-text.tsx';
import { GUEST_ROUTES } from '../../../components/guest/guest-shell.tsx';
import { type GuestSession, api, call } from '../../../lib/api.ts';
import { isSessionGone } from '../../../lib/guest/guest-context.tsx';

type Phase =
  | { readonly kind: 'working' }
  | { readonly kind: 'choose'; readonly current: GuestSession }
  | { readonly kind: 'failed'; readonly error: unknown };

/** Where the URL goes the moment the page opens: the token must not stay in it. */
export const LANDING_CLEAN_PATH = '/t';

/**
 * The QR landing page. The token is taken out of the address bar (and so
 * out of the history, bookmarks and shared links) before anything else
 * happens, kept in memory only, and sent once in a request body.
 *
 * A browser that already sits at a table is asked before it is moved to
 * another one (the old session's orders would no longer be followed here).
 */
export default function QrLandingPage() {
  const t = useTranslations('guest.landing');
  const errorText = useErrorText();
  const router = useRouter();
  const params = useParams<{ token: string }>();
  const token = useRef<string | null>(params.token);
  const started = useRef(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'working' });

  const start = async () => {
    const value = token.current;
    if (value === null) return;
    setPhase({ kind: 'working' });
    try {
      await call(api().POST('/api/v1/guest/sessions', { body: { token: value } }));
      token.current = null;
      router.replace(GUEST_ROUTES.menu);
    } catch (error) {
      setPhase({ kind: 'failed', error });
    }
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    window.history.replaceState(null, '', LANDING_CLEAN_PATH);
    void (async () => {
      try {
        const current = await call(api().GET('/api/v1/guest/session'));
        setPhase({ kind: 'choose', current });
        return;
      } catch (error) {
        if (!isSessionGone(error)) {
          setPhase({ kind: 'failed', error });
          return;
        }
      }
      await start();
    })();
    // Runs once per page load: the token is used a single time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const failure = phase.kind === 'failed' ? phase.error : null;
  const code = failure instanceof ApiError ? failure.code : null;

  return (
    <main id="content" className="guest-main guest-empty tf-stack">
      {phase.kind === 'working' ? <p role="status">{t('opening')}</p> : null}
      {phase.kind === 'choose' ? (
        <section className="tf-card tf-stack" aria-labelledby="switch-title">
          <h1 id="switch-title">{t('switchTitle')}</h1>
          <p>{t('switchBody', { table: phase.current.table.number })}</p>
          <Button
            block
            onClick={() => {
              token.current = null;
              router.replace(GUEST_ROUTES.menu);
            }}
          >
            {t('stay', { table: phase.current.table.number })}
          </Button>
          <Button block variant="secondary" onClick={() => void start()}>
            {t('switch')}
          </Button>
        </section>
      ) : null}
      {phase.kind === 'failed' ? (
        <>
          <Alert tone="danger" live="alert">
            {code === 'QR_INVALID'
              ? t('invalid')
              : code === 'ORDERING_PAUSED'
                ? t('paused')
                : errorText(failure)}
          </Alert>
          {code === 'QR_INVALID' || code === 'ORDERING_PAUSED' ? null : (
            <div>
              <Button onClick={() => void start()}>{t('retry')}</Button>
            </div>
          )}
        </>
      ) : null}
    </main>
  );
}
