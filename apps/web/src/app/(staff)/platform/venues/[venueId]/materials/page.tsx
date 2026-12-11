'use client';

import { Icon } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { WORKSPACE_ROUTES, useAdmin } from '../../../../../../components/admin/admin-context.tsx';
import { QrExport } from '../../../../../../components/materials/qr-export.tsx';

/** "Materijali" (A-218): what the platform prints for a café before its first evening. */
export default function MaterialsPage() {
  const t = useTranslations('platform.materials');
  const { venueId } = useAdmin();
  return (
    <section aria-labelledby="materials-title">
      <div className="admin-section__head">
        <h2 id="materials-title" className="admin-title">
          {t('title')}
        </h2>
      </div>
      <p className="muted">{t('intro')}</p>
      <ul className="materials">
        {(['stands', 'waiter', 'owner'] as const).map((material) => (
          <li key={material} className="tf-card" data-testid={`material-${material}`}>
            <h3>{t(`${material}.title`)}</h3>
            <p>{t(`${material}.body`)}</p>
            <Link
              className="tf-button tf-button--secondary"
              href={`${WORKSPACE_ROUTES.materials(venueId)}/${material}`}
              aria-label={t('openNamed', { name: t(`${material}.title`) })}
            >
              <Icon name="print" /> {t('open')}
            </Link>
          </li>
        ))}
      </ul>
      <QrExport />
    </section>
  );
}
