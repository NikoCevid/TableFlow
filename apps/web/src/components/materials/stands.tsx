'use client';

import { Alert } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { qrImageUrl } from '../../lib/admin/urls.ts';
import { useResource } from '../../lib/admin/use-resource.ts';
import { api, call } from '../../lib/api.ts';
import { byNumber, STAND_TEXTS, standSheets } from '../../lib/platform/guides.ts';
import { useAdmin } from '../admin/admin-context.tsx';
import { useErrorText } from '../error-text.tsx';
import { PrintHead } from './print-head.tsx';

/** "Stalak za stol" (A-218): an A6 card for every table with a code, four to an A4 sheet. */
export function Stands() {
  const t = useTranslations('platform.materials');
  const tc = useTranslations('common');
  const errorText = useErrorText();
  const { venueId, access } = useAdmin();
  const { state } = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}/tables', { params: { path: { venueId } } })),
    [venueId],
  );
  // A stand whose code did not load would be printed without one: it is left out and named.
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const tables = state.status === 'ready' ? state.value : [];
  const { sheets, without } = standSheets(tables.filter(({ id }) => !failed.has(id)));
  const unloaded = tables.filter(({ id }) => failed.has(id)).sort(byNumber);
  return (
    <section>
      <PrintHead title={t('stands.title')} disabled={sheets.length === 0} />
      {state.status === 'loading' ? <p role="status">{tc('loading')}</p> : null}
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {state.status === 'ready' ? (
        <div className="no-print stand-notices">
          {without.length === 0 ? null : (
            <Alert tone="warning">
              {t('stands.without', { tables: without.map(({ number }) => number).join(', ') })}
            </Alert>
          )}
          {unloaded.length === 0 ? null : (
            <Alert tone="danger" live="alert">
              {t('stands.unloaded', { tables: unloaded.map(({ number }) => number).join(', ') })}
            </Alert>
          )}
          {sheets.length === 0 && unloaded.length === 0 ? <p>{t('stands.empty')}</p> : null}
        </div>
      ) : null}
      {sheets.length === 0 ? null : (
        <div className="sheet-scroll" tabIndex={0} role="region" aria-label={t('stands.title')}>
          {sheets.map((sheet) => (
            <div key={sheet[0]?.id} className="sheet-a4 stand-sheet" data-testid="stand-sheet">
              {sheet.map((table) => (
                <section
                  key={table.id}
                  className="stand"
                  data-testid="stand"
                  data-number={table.number}
                  lang="hr"
                >
                  <p className="stand__venue">{access.venueName}</p>
                  <p
                    className={
                      table.number.length > 6 ? 'stand__table stand__table--long' : 'stand__table'
                    }
                  >
                    <strong>
                      {STAND_TEXTS.table.hr} {table.number}
                    </strong>
                    <span lang="en">
                      {STAND_TEXTS.table.en} {table.number}
                    </span>
                  </p>
                  <img
                    className="stand__qr"
                    src={qrImageUrl(venueId, table.id)}
                    onError={() => {
                      setFailed((before) => new Set(before).add(table.id));
                    }}
                    alt={`QR kod: ${STAND_TEXTS.table.hr} ${table.number}`}
                  />
                  <p className="stand__scan">
                    <strong>{STAND_TEXTS.scan.hr}</strong>
                    <span lang="en">{STAND_TEXTS.scan.en}</span>
                  </p>
                  <p className="stand__pay">
                    {STAND_TEXTS.pay.hr} · <span lang="en">{STAND_TEXTS.pay.en}</span>
                  </p>
                </section>
              ))}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
