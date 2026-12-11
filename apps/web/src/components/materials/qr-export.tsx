'use client';

import {
  MAX_TABLES_PER_QR_EXPORT,
  QR_EXPORT_OMISSIONS,
  QR_EXPORT_OMITTED_HEADER,
  qrExportFileName,
} from '@tableflow/shared';
import { Alert, Button, Icon } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useResource } from '../../lib/admin/use-resource.ts';
import { api, call, callWithResponse } from '../../lib/api.ts';
import { saveFile } from '../../lib/save-file.ts';
import { type QrOmitted, readOmitted } from '../../lib/platform/qr-export.ts';
import { useAdmin } from '../admin/admin-context.tsx';
import { useErrorText } from '../error-text.tsx';

/**
 * "QR kodovi za tiskaru" (A-221): a ZIP with a vector, a large PNG and a
 * finished sticker for each table. A test address is said before the download,
 * and tables left out are named after it.
 */
export function QrExport() {
  const t = useTranslations('platform.materials.printShop');
  const tc = useTranslations('common');
  const errorText = useErrorText();
  const { venueId, access } = useAdmin();
  const path = { params: { path: { venueId } } };
  const { state } = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}/qr-export', path)),
    [venueId],
  );
  const [some, setSome] = useState(false);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [omitted, setOmitted] = useState<QrOmitted | null>(null);

  const tables = state.status === 'ready' ? state.value.tables : [];
  const ready = tables.filter(({ hasActiveQrCode }) => hasActiveQrCode);
  const without = tables.filter(({ hasActiveQrCode }) => !hasActiveQrCode);
  const count = some ? chosen.size : ready.length;
  const tooMany = (some ? chosen.size : tables.length) > MAX_TABLES_PER_QR_EXPORT;

  async function download() {
    setBusy(true);
    setError(null);
    setOmitted(null);
    try {
      const { data, response } = await callWithResponse(
        api().POST('/api/v1/venues/{venueId}/qr-export', {
          ...path,
          body: some ? { tableIds: [...chosen] } : {},
          parseAs: 'blob',
        }),
      );
      saveFile(data, qrExportFileName(access.venueName));
      setOmitted(readOmitted(response.headers.get(QR_EXPORT_OMITTED_HEADER)));
    } catch (problem) {
      setError(problem);
    } finally {
      setBusy(false);
    }
  }

  const left = omitted ?? (without.length === 0 ? {} : { no_code: without.map((x) => x.number) });
  return (
    <section
      className="tf-card qr-export"
      aria-labelledby="qr-export-title"
      data-testid="qr-export"
    >
      <h3 id="qr-export-title">{t('title')}</h3>
      <p>{t('body')}</p>
      {state.status === 'loading' ? <p role="status">{tc('loading')}</p> : null}
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {state.status === 'ready' ? (
        <>
          {state.value.testAddress ? (
            <Alert tone="danger" live="none">
              <strong>{t('testAddress')}</strong>
              <br />
              {t('address', { address: state.value.address })}
            </Alert>
          ) : null}
          {QR_EXPORT_OMISSIONS.map((reason) =>
            left[reason] === undefined ? null : (
              <Alert key={reason} tone="warning">
                {t(`omitted.${reason}`, { tables: left[reason].join(', ') })}
              </Alert>
            ),
          )}
          {error === null ? null : (
            <Alert tone="danger" live="alert">
              {errorText(error)}
            </Alert>
          )}
          {ready.length === 0 ? (
            <p>{t('empty')}</p>
          ) : (
            <>
              <label className="qr-export__some">
                <input
                  type="checkbox"
                  checked={some}
                  onChange={(event) => {
                    setSome(event.target.checked);
                  }}
                />
                {t('some')}
              </label>
              {some ? (
                <fieldset className="qr-export__tables">
                  <legend>{t('tables')}</legend>
                  {ready.map(({ id, number }) => (
                    <label key={id}>
                      <input
                        type="checkbox"
                        checked={chosen.has(id)}
                        onChange={(event) => {
                          const next = new Set(chosen);
                          if (event.target.checked) next.add(id);
                          else next.delete(id);
                          setChosen(next);
                        }}
                      />
                      {number}
                    </label>
                  ))}
                </fieldset>
              ) : null}
              {tooMany ? (
                <Alert tone="warning">{t('tooMany', { limit: MAX_TABLES_PER_QR_EXPORT })}</Alert>
              ) : null}
              <div className="qr-export__go">
                <Button
                  busy={busy}
                  disabled={count === 0 || tooMany}
                  onClick={() => {
                    void download();
                  }}
                >
                  <Icon name="download" /> {t('download')}
                </Button>
                <span className="muted">{t('count', { count })}</span>
              </div>
            </>
          )}
        </>
      ) : null}
    </section>
  );
}
