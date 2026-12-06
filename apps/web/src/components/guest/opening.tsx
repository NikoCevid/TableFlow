'use client';

import { Alert, Button } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';

/** After this long, a guest waiting for the menu is told so and may try again (A-212). */
export const SLOW_OPENING_MS = 8000;

/**
 * "Otvaramo meni…" while a guest screen loads. Past `SLOW_OPENING_MS` it says
 * that loading takes longer than usual and offers "Pokušaj ponovno", instead
 * of waiting without end. `onRetry` must be safe to repeat (a read, or the
 * same table's scan again).
 */
export function Opening({ onRetry }: { readonly onRetry: () => void }) {
  const t = useTranslations('guest.landing');
  const [attempt, setAttempt] = useState(0);
  // The attempt that took too long; a new attempt is not slow (yet).
  const [slowAttempt, setSlowAttempt] = useState<number | null>(null);
  const slow = slowAttempt === attempt;

  useEffect(() => {
    const timer = setTimeout(() => {
      setSlowAttempt(attempt);
    }, SLOW_OPENING_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [attempt]);

  return (
    <div className="tf-stack" data-testid="guest-opening">
      <p role="status">{t('opening')}</p>
      {slow ? (
        <>
          <Alert tone="warning" live="status">
            {t('slow')}
          </Alert>
          <div>
            <Button
              onClick={() => {
                setAttempt((n) => n + 1);
                onRetry();
              }}
            >
              {t('retry')}
            </Button>
          </div>
        </>
      ) : null}
    </div>
  );
}
