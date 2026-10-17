'use client';

import { Alert, Button } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useAdmin } from '../../../../../../../components/admin/admin-context.tsx';
import { useErrorText } from '../../../../../../../components/error-text.tsx';
import { api, call } from '../../../../../../../lib/api.ts';
import { qrImageUrl } from '../../../../../../../lib/admin/urls.ts';
import { useResource } from '../../../../../../../lib/admin/use-resource.ts';

/** A printable sheet of every active table's QR code with its number. */
export default function PrintQrPage() {
  const t = useTranslations();
  const tt = useTranslations('admin.tables');
  const errorText = useErrorText();
  const { venueId, membership } = useAdmin();
  const { state } = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}/tables', { params: { path: { venueId } } })),
    [venueId],
  );
  return (
    <section className="tf-stack">
      <div className="admin-section__head no-print">
        <h2>{tt('printTitle')}</h2>
        <Button
          onClick={() => {
            window.print();
          }}
        >
          {tt('printOne')}
        </Button>
      </div>
      <p className="muted no-print">{tt('printHint')}</p>
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
      {state.status === 'ready' ? (
        <div className="qr-sheet">
          {state.value
            .filter((table) => table.active && table.hasActiveQrCode)
            .map((table) => (
              <figure key={table.id} className="qr-card">
                <img src={qrImageUrl(venueId, table.id)} alt={`${tt('qr')} ${table.number}`} />
                <figcaption>
                  <strong>{membership.venueName}</strong>
                  <br />
                  {tt('number')}: {table.number}
                  {table.name === null ? '' : ` · ${table.name}`}
                </figcaption>
              </figure>
            ))}
        </div>
      ) : null}
    </section>
  );
}
