'use client';

import { Alert } from '@tableflow/ui';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useErrorText } from '../../components/error-text.tsx';
import { api, call } from '../../lib/api.ts';
import { ROUTES } from '../../lib/navigation.ts';

const TOKEN = /^#token=([A-Za-z0-9_-]{43})$/;

/**
 * The kitchen tablet's pairing page (A-205 phase 2e). The token travels behind
 * `#`, so no server ever logs it; the page takes it out of the address at
 * once (it must not stay in the history or be shared), posts it once, and
 * opens the kitchen screen.
 */
export default function PairPage() {
  const t = useTranslations('device');
  const errorText = useErrorText();
  const router = useRouter();
  const [state, setState] = useState<'pairing' | 'missing' | { failed: unknown }>('pairing');
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = TOKEN.exec(window.location.hash)?.[1];
    // Out of the address bar and the history before anything else.
    window.history.replaceState(null, '', window.location.pathname);
    if (token === undefined) {
      // Said after this effect (no state change while it runs).
      void Promise.resolve().then(() => {
        setState('missing');
      });
      return;
    }
    call(api().POST('/api/v1/devices/pair', { body: { token } })).then(
      () => {
        router.replace(ROUTES.deviceKitchen);
      },
      (error: unknown) => {
        setState({ failed: error });
      },
    );
  }, [router]);

  return (
    <main id="content" className="shell-main device-page">
      <h1>{t('pairTitle')}</h1>
      {state === 'pairing' ? (
        <p role="status">{t('pairing')}</p>
      ) : state === 'missing' ? (
        <Alert tone="warning">{t('noToken')}</Alert>
      ) : (
        <Alert tone="danger" live="alert">
          <span data-testid="pair-failed">{t('pairFailed')}</span>
          <span className="tf-visually-hidden"> ({errorText(state.failed)})</span>
        </Alert>
      )}
    </main>
  );
}
