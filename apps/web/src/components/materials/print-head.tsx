'use client';

import { Button, Icon } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { WORKSPACE_ROUTES, useAdmin } from '../admin/admin-context.tsx';

/** Above a page to print, on the screen only: back, its name, "Ispiši", and how. */
export function PrintHead({
  title,
  disabled = false,
}: {
  readonly title: string;
  readonly disabled?: boolean;
}) {
  const t = useTranslations('platform.materials');
  const { venueId } = useAdmin();
  return (
    <div className="no-print">
      <p>
        <Link href={WORKSPACE_ROUTES.materials(venueId)}>← {t('title')}</Link>
      </p>
      <div className="admin-section__head">
        <h2 className="admin-title">{title}</h2>
        <Button
          disabled={disabled}
          onClick={() => {
            window.print();
          }}
        >
          <Icon name="print" /> {t('print')}
        </Button>
      </div>
      <p className="muted">{t('printHint')}</p>
    </div>
  );
}
