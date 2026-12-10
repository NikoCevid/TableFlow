'use client';

import { useTranslations } from 'next-intl';
import { useEffect } from 'react';
import { reportClientError } from '../components/error-reporting.tsx';

/** A page that broke while rendering: says so, offers to try again, and reports it (A-217). */
export default function ErrorPage({ error, reset }: { error: Error; reset: () => void }) {
  const t = useTranslations();
  useEffect(() => {
    reportClientError(error);
  }, [error]);
  return (
    <main id="content" className="app-not-found tf-stack" role="alert">
      <h1>{t('errors.brokenTitle')}</h1>
      <p>{t('errors.brokenText')}</p>
      <p>
        <button type="button" className="tf-button tf-button--primary" onClick={reset}>
          {t('common.retry')}
        </button>
      </p>
    </main>
  );
}
