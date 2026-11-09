'use client';

import { Alert } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useErrorText } from '../../../../components/error-text.tsx';
import { VenueWizard } from '../../../../components/platform/venue-wizard.tsx';
import { ROUTES } from '../../../../lib/navigation.ts';
import { useStaffSession } from '../../../../lib/use-staff-session.ts';

/** "Dodaj kafić" (A-190): the platform's wizard for a new venue. */
export default function NewVenuePage() {
  const t = useTranslations();
  const errorText = useErrorText();
  const session = useStaffSession();

  if (session.status !== 'ready') {
    return (
      <main id="content" className="shell-main">
        {session.status === 'error' ? (
          <Alert tone="danger" live="alert">
            {errorText(session.error)}
          </Alert>
        ) : (
          <p role="status">{t('common.loading')}</p>
        )}
      </main>
    );
  }
  if (!session.me.user.isPlatformAdmin) {
    return (
      <main id="content" className="shell-main tf-stack">
        <Alert tone="warning">{t('platform.noAccess')}</Alert>
        <p>
          <Link href={ROUTES.venues}>{t('nav.venues')}</Link>
        </p>
      </main>
    );
  }
  return (
    <div className="admin">
      <header className="shell-header">
        <h1>{t('platform.wizard.title')}</h1>
        <Link className="tf-button tf-button--ghost" href={ROUTES.platform}>
          {t('platform.workspace.back')}
        </Link>
      </header>
      <main id="content" className="admin__main">
        <VenueWizard />
      </main>
    </div>
  );
}
