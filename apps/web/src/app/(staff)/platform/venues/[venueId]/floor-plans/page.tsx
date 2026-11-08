'use client';

import { Alert } from '@tableflow/ui';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useErrorText } from '../../../../../../components/error-text.tsx';
import { FloorPlanEditor } from '../../../../../../components/floor-plan/floor-plan-editor.tsx';
import { useResource } from '../../../../../../lib/admin/use-resource.ts';
import { api, call } from '../../../../../../lib/api.ts';
import { ROUTES } from '../../../../../../lib/navigation.ts';
import { useStaffSession } from '../../../../../../lib/use-staff-session.ts';

/**
 * The floor plan editor of one venue (A-183). Only for the platform
 * administrator: venue staff have no way here, and the API refuses them anyway.
 */
export default function PlatformFloorPlansPage() {
  const t = useTranslations();
  const errorText = useErrorText();
  const session = useStaffSession();
  const { venueId } = useParams<{ venueId: string }>();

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
  return <Editor venueId={venueId} />;
}

function Editor({ venueId }: { readonly venueId: string }) {
  const t = useTranslations('floorPlan');
  const { state } = useResource(
    () => call(api().GET('/api/v1/platform/venues', { params: { query: { limit: 100 } } })),
    [],
  );
  const venue =
    state.status === 'ready'
      ? state.value.find((candidate) => candidate.id === venueId)
      : undefined;
  return (
    <div className="fp-page">
      <header className="shell-header">
        <h1>{venue === undefined ? t('title') : t('editorTitle', { venue: venue.name })}</h1>
        <Link className="tf-button tf-button--ghost" href={ROUTES.platform}>
          {t('backToPlatform')}
        </Link>
      </header>
      <main id="content" className="fp-main">
        <FloorPlanEditor venueId={venueId} />
      </main>
    </div>
  );
}
