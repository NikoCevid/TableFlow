'use client';

import { createDevicePairingSchema } from '@tableflow/validation';
import { Alert, Badge, Button, Dialog, TextField } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import QRCode from 'qrcode';
import { type SubmitEvent, useEffect, useState } from 'react';
import { DEFAULT_TIME_ZONE } from '../../i18n/locales.ts';
import { api, call } from '../../lib/api.ts';
import { check } from '../../lib/admin/form.ts';
import { can } from '../../lib/admin/permissions.ts';
import { useResource } from '../../lib/admin/use-resource.ts';
import { displayDateTime } from '../../lib/format.ts';
import { formText } from '../../lib/form.ts';
import { useErrorText } from '../error-text.tsx';
import { useAdmin } from './admin-context.tsx';
import { ConfirmDialog } from './confirm-dialog.tsx';

interface Device {
  readonly id: string;
  readonly name: string;
  readonly station: 'BAR' | 'KITCHEN';
  readonly createdAt: string;
  readonly createdBy: { readonly id: string; readonly name: string } | null;
  readonly pairedAt: string | null;
  readonly lastSeenAt: string | null;
}

interface Pairing {
  readonly name: string;
  readonly url: string;
  readonly expiresAt: string;
}

/**
 * "Kuhinjski uređaji" (A-205 phase 2e): the venue's paired kitchen tablets.
 * Pairing is the OWNER's and MANAGER's (`device.pair`); listing and revoking
 * also the platform's (`device.manage`). Shown only where the venue works with
 * a kitchen, so a café's administration is unchanged.
 */
export function KitchenDevicesSection() {
  const td = useTranslations('admin.devices');
  const errorText = useErrorText();
  const { venueId, access } = useAdmin();
  const mayManage = can(access, 'device.manage');
  const mayPair = can(access, 'device.pair');
  const venue = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}', { params: { path: { venueId } } })),
    [venueId],
  );
  const kitchen =
    venue.state.status === 'ready' && venue.state.value.features.includes('kitchen_flow');
  const devices = useResource(
    () =>
      kitchen && mayManage
        ? call(api().GET('/api/v1/venues/{venueId}/devices', { params: { path: { venueId } } }))
        : Promise.resolve({ items: [] as Device[] }),
    [venueId, kitchen, mayManage],
  );
  const [naming, setNaming] = useState(false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [revoking, setRevoking] = useState<Device | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const timeZone = venue.state.status === 'ready' ? venue.state.value.timezone : DEFAULT_TIME_ZONE;

  if (!kitchen || !mayManage) return null;
  const items = devices.state.status === 'ready' ? devices.state.value.items : [];

  return (
    <section
      className="admin-section"
      aria-labelledby="devices-title"
      data-testid="kitchen-devices"
    >
      <div className="admin-section__head">
        <h3 id="devices-title">{td('title')}</h3>
        {mayPair ? (
          <Button
            onClick={() => {
              setNotice(null);
              setNaming(true);
            }}
          >
            {td('pair')}
          </Button>
        ) : null}
      </div>
      <p className="muted">{td('intro')}</p>
      {notice === null ? null : (
        <Alert tone={notice.ok ? 'success' : 'danger'} live="status">
          {notice.text}
        </Alert>
      )}
      {devices.state.status === 'error' ? (
        <Alert tone="danger">{errorText(devices.state.error)}</Alert>
      ) : items.length === 0 ? (
        <p className="muted">{td('none')}</p>
      ) : (
        <table className="tf-table">
          <thead>
            <tr>
              <th scope="col">{td('name')}</th>
              <th scope="col">{td('station')}</th>
              <th scope="col">{td('pairedBy')}</th>
              <th scope="col">{td('lastSeen')}</th>
              <th scope="col">
                <span className="tf-visually-hidden">{td('actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((device) => (
              <tr key={device.id} data-testid="device-row" data-name={device.name}>
                <th scope="row">{device.name}</th>
                <td>{td('stationKitchen')}</td>
                <td>
                  {device.createdBy?.name ?? td('someone')} ·{' '}
                  {displayDateTime(device.createdAt, timeZone)}
                </td>
                <td>
                  {device.pairedAt === null ? (
                    <Badge tone="warning">{td('notPaired')}</Badge>
                  ) : device.lastSeenAt === null ? (
                    '—'
                  ) : (
                    displayDateTime(device.lastSeenAt, timeZone)
                  )}
                </td>
                <td>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setNotice(null);
                      setRevoking(device);
                    }}
                  >
                    {td('revoke')}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <NameDialog
        open={naming}
        onClose={() => {
          setNaming(false);
        }}
        onCreated={(created) => {
          setNaming(false);
          setPairing(created);
          devices.reload();
        }}
      />
      <PairingDialog
        pairing={pairing}
        timeZone={timeZone}
        onClose={() => {
          setPairing(null);
          devices.reload();
        }}
      />
      <RevokeDialog
        device={revoking}
        onClose={() => {
          setRevoking(null);
        }}
        onDone={(device) => {
          setRevoking(null);
          setNotice({ ok: true, text: td('revoked', { name: device.name }) });
          devices.reload();
        }}
      />
    </section>
  );
}

function NameDialog({
  open,
  onClose,
  onCreated,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onCreated: (pairing: Pairing) => void;
}) {
  const td = useTranslations('admin.devices');
  const tc = useTranslations('common');
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = formText(new FormData(event.currentTarget), 'name').trim();
    const body = check(createDevicePairingSchema, { name });
    if (!body.ok) {
      setFailure(new Error(td('nameRequired')));
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const created = await call(
        api().POST('/api/v1/venues/{venueId}/devices/pairings', {
          params: { path: { venueId } },
          body: body.data,
        }),
      );
      onCreated({ name: created.device.name, url: created.url, expiresAt: created.expiresAt });
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      title={td('pairTitle')}
      onClose={onClose}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {tc('cancel')}
          </Button>
          <Button type="submit" form="device-pairing-form" busy={busy}>
            {td('createLink')}
          </Button>
        </>
      }
    >
      <form
        id="device-pairing-form"
        className="tf-stack"
        noValidate
        onSubmit={(event) => void submit(event)}
      >
        <p>{td('pairIntro')}</p>
        <TextField label={td('name')} name="name" defaultValue={td('defaultName')} required />
        {failure === null ? null : (
          <Alert tone="danger" live="alert">
            {failure instanceof Error && failure.message === td('nameRequired')
              ? failure.message
              : errorText(failure)}
          </Alert>
        )}
      </form>
    </Dialog>
  );
}

/** The link, shown ONCE, as a QR code for the tablet and as text. Never kept in the page. */
function PairingDialog({
  pairing,
  timeZone,
  onClose,
}: {
  readonly pairing: Pairing | null;
  readonly timeZone: string;
  readonly onClose: () => void;
}) {
  const td = useTranslations('admin.devices');
  const [drawn, setDrawn] = useState<{ url: string; image: string } | null>(null);
  const url = pairing?.url ?? null;
  const qr = drawn !== null && drawn.url === url ? drawn.image : null;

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
      open={pairing !== null}
      title={pairing === null ? '' : td('linkTitle', { name: pairing.name })}
      closeLabel={td('close')}
      onClose={onClose}
      actions={
        <Button variant="secondary" onClick={onClose}>
          {td('done')}
        </Button>
      }
    >
      {pairing === null ? null : (
        <div className="tf-stack setup-link" data-testid="device-pairing">
          <Alert tone="warning">{td('once')}</Alert>
          <p>{td('linkIntro')}</p>
          <div className="setup-link__qr">
            {qr === null ? null : (
              <img src={qr} alt={td('qrAlt', { name: pairing.name })} width={280} height={280} />
            )}
          </div>
          <label className="tf-field">
            <span className="tf-field__label">{td('linkLabel')}</span>
            <input
              className="tf-input"
              readOnly
              value={pairing.url}
              data-testid="device-pairing-url"
              onFocus={(event) => {
                event.currentTarget.select();
              }}
            />
          </label>
          <p className="muted">
            {td('valid', { time: displayDateTime(pairing.expiresAt, timeZone) })}
          </p>
        </div>
      )}
    </Dialog>
  );
}

function RevokeDialog({
  device,
  onClose,
  onDone,
}: {
  readonly device: Device | null;
  readonly onClose: () => void;
  readonly onDone: (device: Device) => void;
}) {
  const td = useTranslations('admin.devices');
  const { venueId } = useAdmin();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const run = async () => {
    if (device === null) return;
    setBusy(true);
    setError(null);
    try {
      await call(
        api().POST('/api/v1/venues/{venueId}/devices/{deviceId}/revoke', {
          params: { path: { venueId, deviceId: device.id } },
        }),
      );
      onDone(device);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      open={device !== null}
      title={device === null ? '' : td('revokeTitle', { name: device.name })}
      body={td('revokeBody')}
      confirmLabel={td('revoke')}
      busy={busy}
      error={error}
      onConfirm={() => void run()}
      onClose={() => {
        setError(null);
        onClose();
      }}
    />
  );
}
