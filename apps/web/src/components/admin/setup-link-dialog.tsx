'use client';

import { Alert, Button, Dialog } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import QRCode from 'qrcode';
import { useEffect, useState } from 'react';
import { DEFAULT_TIME_ZONE } from '../../i18n/locales.ts';
import { useFormat } from '../../lib/use-format.ts';

export interface ShownSetupLink {
  /** Whose link it is: "Konobar Ivo" or an e-mail address. */
  readonly who: string;
  readonly kind: 'invitation' | 'login';
  readonly url: string;
  readonly expiresAt: string;
  readonly emailed: boolean;
}

/**
 * A link to set a password, shown ONCE (A-189): as a QR code to scan on the
 * person's tablet or phone, and as text to copy. It is not kept anywhere in
 * the page; closing the panel is the end of it (a new one can be issued).
 */
export function SetupLinkDialog({
  link,
  onClose,
}: {
  readonly link: ShownSetupLink | null;
  readonly onClose: () => void;
}) {
  const { displayDateTime } = useFormat();
  const ts = useTranslations('admin.staff.setup');
  // Both belong to one link: a new link shows neither until its own is ready.
  const [drawn, setDrawn] = useState<{ url: string; image: string } | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const url = link?.url ?? null;
  const qr = drawn !== null && drawn.url === url ? drawn.image : null;
  const copied = url !== null && copiedUrl === url;

  useEffect(() => {
    if (url === null) return;
    let live = true;
    QRCode.toDataURL(url, { errorCorrectionLevel: 'M', margin: 1, width: 280 }).then(
      (image) => {
        if (live) setDrawn({ url, image });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [url]);

  return (
    <Dialog
      open={link !== null}
      title={
        link === null
          ? ''
          : ts(link.kind === 'invitation' ? 'titleInvite' : 'titleLogin', { who: link.who })
      }
      closeLabel={ts('close')}
      onClose={onClose}
      actions={
        <Button variant="secondary" onClick={onClose}>
          {ts('done')}
        </Button>
      }
    >
      {link === null ? null : (
        <div className="tf-stack setup-link" data-testid="setup-link">
          <Alert tone="warning">{ts('once')}</Alert>
          <p>{ts(link.kind === 'invitation' ? 'introInvite' : 'introLogin')}</p>
          <div className="setup-link__qr">
            {qr === null ? null : (
              <img src={qr} alt={ts('qrAlt', { who: link.who })} width={280} height={280} />
            )}
          </div>
          <label className="tf-field">
            <span className="tf-field__label">{ts('linkLabel')}</span>
            <input
              className="tf-input"
              readOnly
              value={link.url}
              onFocus={(event) => {
                event.currentTarget.select();
              }}
              data-testid="setup-link-url"
            />
          </label>
          <div className="row-actions">
            <Button
              variant="secondary"
              onClick={() => {
                void navigator.clipboard.writeText(link.url).then(
                  () => {
                    setCopiedUrl(link.url);
                  },
                  () => {
                    setCopiedUrl(null);
                  },
                );
              }}
            >
              {ts('copy')}
            </Button>
            {copied ? (
              <span role="status" className="muted">
                {ts('copied')}
              </span>
            ) : null}
          </div>
          <p className="muted">
            {ts('valid', { time: displayDateTime(link.expiresAt, DEFAULT_TIME_ZONE) })}{' '}
            {link.emailed ? ts('emailed') : ts('notEmailed')}
          </p>
        </div>
      )}
    </Dialog>
  );
}
