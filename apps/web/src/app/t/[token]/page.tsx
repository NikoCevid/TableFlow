'use client';

import { ApiError } from '@tableflow/api-client';
import { Alert, Button } from '@tableflow/ui';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useErrorText } from '../../../components/error-text.tsx';
import { GUEST_ROUTES } from '../../../components/guest/routes.ts';
import { Opening } from '../../../components/guest/opening.tsx';
import { api, call } from '../../../lib/api.ts';
import { retryWhileBusy } from '../../../lib/guest/busy-retry.ts';
import { otherTable } from '../../../lib/guest/order-problems.ts';
import { LanguageMenu } from '../../../components/language-menu.tsx';
import { ThemeMenu } from '../../../components/theme-menu.tsx';

type Phase =
  | { readonly kind: 'working' }
  | { readonly kind: 'choose'; readonly current: string; readonly scanned: string }
  | { readonly kind: 'failed'; readonly error: unknown };

/** Where the URL goes the moment the page opens: the token must not stay in it. */
export const LANDING_CLEAN_PATH = '/t';

/**
 * The QR landing page. The token is taken out of the address bar (and so
 * out of the back/forward history, bookmarks and shared links) before
 * anything else happens, kept in memory only, and sent in a request body.
 *
 * The server says whether the browser already sits at ANOTHER table
 * (409 `other_table`); only then is the guest asked before moving (the old
 * table's orders would no longer be followed here). Scanning one's own table
 * again simply continues.
 */
export default function QrLandingPage() {
  const t = useTranslations('guest.landing');
  const errorText = useErrorText();
  const router = useRouter();
  const params = useParams<{ token: string }>();
  const token = useRef<string>(params.token);
  const started = useRef(false);
  /** The server seated this browser: only the way to the menu is left. */
  const seated = useRef(false);
  const [phase, setPhase] = useState<Phase>({ kind: 'working' });

  const start = async (switchTable: boolean, wholePage = false) => {
    setPhase({ kind: 'working' });
    try {
      await retryWhileBusy(() =>
        call(
          api().POST('/api/v1/guest/sessions', {
            body: switchTable ? { token: token.current, switchTable } : { token: token.current },
          }),
        ),
      );
      seated.current = true;
      if (wholePage) window.location.replace(GUEST_ROUTES.menu);
      else router.replace(GUEST_ROUTES.menu);
    } catch (error) {
      const tables = otherTable(error);
      setPhase(tables === null ? { kind: 'failed', error } : { kind: 'choose', ...tables });
    }
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    window.history.replaceState(null, '', LANDING_CLEAN_PATH);
    void start(false);
    // Runs once per page load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const failure = phase.kind === 'failed' ? phase.error : null;
  const code = failure instanceof ApiError ? failure.code : null;

  return (
    <main id="content" className="guest-main guest-empty tf-stack">
      <div className="corner-menus">
        <ThemeMenu />
        <LanguageMenu owner="guest" />
      </div>
      {phase.kind === 'working' ? (
        <Opening
          onRetry={() => {
            // Seated already: the menu opens as a whole page. Not yet: the
            // same code again (scanning one's own table again only continues).
            if (seated.current) window.location.replace(GUEST_ROUTES.menu);
            else void start(false, true);
          }}
        />
      ) : null}
      {phase.kind === 'choose' ? (
        <section className="tf-card tf-stack" aria-labelledby="switch-title">
          <h1 id="switch-title">{t('switchTitle')}</h1>
          <p>{t('switchBody', { current: phase.current, scanned: phase.scanned })}</p>
          <Button
            block
            onClick={() => {
              router.replace(GUEST_ROUTES.menu);
            }}
          >
            {t('stay', { current: phase.current })}
          </Button>
          <Button block variant="secondary" onClick={() => void start(true)}>
            {t('switch', { scanned: phase.scanned })}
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
              <Button onClick={() => void start(false)}>{t('retry')}</Button>
            </div>
          )}
          <p>
            <Link href={GUEST_ROUTES.menu}>{t('toMenu')}</Link>
          </p>
        </>
      ) : null}
    </main>
  );
}
