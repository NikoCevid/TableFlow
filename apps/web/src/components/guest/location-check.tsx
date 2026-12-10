'use client';

import { call } from '@tableflow/api-client';
import type { LocationOutcome } from '@tableflow/types';
import { Alert, Button, Icon } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { api } from '../../lib/api.ts';
import { LegalLinks } from '../legal/legal-links.tsx';
import { readPosition } from '../../lib/guest/location.ts';

/**
 * A-213 B15, in the basket of a venue that checks: one short sentence and one
 * button, "Dopusti lokaciju". The phone's position goes to the server once
 * and is dropped; only the outcome comes back. Outside, or the phone could
 * not tell: say so, try again or ask the waiter. Blocked in the browser: show
 * how to allow it, in three pictures.
 *
 * `onCleared` runs when the guest may order (inside, or let through by staff
 * meanwhile: `recheck` reads the session again before asking the phone).
 */
export function LocationCheck({
  outcome,
  recheck,
  onOutcome,
  onError,
}: {
  readonly outcome: LocationOutcome | null;
  /** Reads the session again; true when staff have let it through meanwhile. */
  readonly recheck: () => Promise<boolean>;
  readonly onOutcome: (outcome: LocationOutcome) => void;
  readonly onError: (error: unknown) => void;
}) {
  const t = useTranslations('guest.location');
  const [busy, setBusy] = useState(false);

  const ask = async () => {
    setBusy(true);
    try {
      if (outcome !== null && (await recheck())) return;
      const report = await readPosition();
      const answer = await call(api().POST('/api/v1/guest/session/location', { body: report }));
      onOutcome(answer.outcome);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  const action = (
    <Button block busy={busy} data-testid="location-allow" onClick={() => void ask()}>
      <Icon name="pin" />
      {outcome === null ? t('allow') : t('retry')}
    </Button>
  );

  return (
    <section
      className="tf-card tf-card--sand location-check"
      aria-labelledby="location-title"
      data-testid="location-check"
      data-outcome={outcome ?? 'none'}
    >
      <h2 id="location-title" className="location-check__title">
        {outcome === 'REFUSED' ? t('blockedTitle') : t('title')}
      </h2>
      {outcome === null ? <p>{t('intro')}</p> : null}
      {outcome === 'OUTSIDE' ? (
        <Alert tone="warning" live="alert">
          {t('outside')}
        </Alert>
      ) : null}
      {outcome === 'UNAVAILABLE' ? (
        <Alert tone="warning" live="alert">
          {t('unavailable')}
        </Alert>
      ) : null}
      {outcome === 'REFUSED' ? (
        <>
          <p role="alert">{t('blockedIntro')}</p>
          <ol className="location-steps" data-testid="location-steps">
            <li>
              <StepLock />
              <span>{t('step1')}</span>
            </li>
            <li>
              <StepAllow />
              <span>{t('step2')}</span>
            </li>
            <li>
              <StepRetry />
              <span>{t('step3')}</span>
            </li>
          </ol>
          <p className="muted">{t('askWaiter')}</p>
        </>
      ) : null}
      {outcome === null ? null : <p className="muted location-check__intro">{t('intro')}</p>}
      {action}
      <LegalLinks />
    </section>
  );
}

/* Three small pictures of a phone's browser. Decorative: the text beside each says it all. */

const PHONE = { width: 88, height: 120, viewBox: '0 0 88 120' } as const;

function Frame({ children }: { readonly children: React.ReactNode }) {
  return (
    <svg {...PHONE} aria-hidden="true" focusable="false" className="location-steps__picture">
      <rect x="2" y="2" width="84" height="116" rx="12" className="lp-phone" />
      <rect x="8" y="10" width="72" height="16" rx="8" className="lp-bar" />
      {children}
    </svg>
  );
}

function StepLock() {
  return (
    <Frame>
      {/* The lock beside the address, ringed. */}
      <circle cx="18" cy="18" r="9" className="lp-ring" />
      <rect x="14" y="17" width="8" height="6" rx="1" className="lp-ink" />
      <path d="M15.5 17v-2a2.5 2.5 0 0 1 5 0v2" className="lp-stroke" />
      <rect x="30" y="16" width="42" height="4" rx="2" className="lp-muted" />
      <rect x="12" y="38" width="64" height="8" rx="4" className="lp-muted" />
      <rect x="12" y="52" width="48" height="8" rx="4" className="lp-muted" />
    </Frame>
  );
}

function StepAllow() {
  return (
    <Frame>
      {/* A settings sheet: "Lokacija" with its switch on. */}
      <rect x="8" y="40" width="72" height="56" rx="8" className="lp-sheet" />
      <path
        d="M22 56c0 6-6 12-6 12s-6-6-6-12a6 6 0 0 1 12 0z"
        className="lp-ink"
        transform="translate(4 -2)"
      />
      <rect x="30" y="52" width="22" height="5" rx="2.5" className="lp-muted" />
      <rect x="56" y="50" width="18" height="10" rx="5" className="lp-on" />
      <circle cx="69" cy="55" r="4" className="lp-knob" />
      <rect x="16" y="74" width="56" height="5" rx="2.5" className="lp-muted" />
    </Frame>
  );
}

function StepRetry() {
  return (
    <Frame>
      {/* The page again, its button ringed. */}
      <rect x="12" y="38" width="64" height="8" rx="4" className="lp-muted" />
      <rect x="12" y="84" width="64" height="16" rx="8" className="lp-button" />
      <rect x="9" y="81" width="70" height="22" rx="11" className="lp-ring" />
    </Frame>
  );
}
