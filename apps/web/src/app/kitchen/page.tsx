'use client';

import { Alert } from '@tableflow/ui';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { KitchenBoard } from '../../components/kitchen/kitchen-screen.tsx';
import { api, call } from '../../lib/api.ts';

interface DeviceMe {
  readonly deviceId: string;
  readonly name: string;
  readonly venueId: string;
  readonly venueName: string;
  readonly venueTimezone: string;
}

/**
 * A paired kitchen device's screen (A-205 phase 2e): its venue and station
 * come from its session (`GET /devices/me`), never from the address. A device
 * has no other page; revoked or timed out, it says so.
 */
export default function DeviceKitchenPage() {
  const t = useTranslations('device');
  const ended = useSearchParams().get('ended') === '1';
  const [me, setMe] = useState<DeviceMe | null | 'loading'>('loading');

  useEffect(() => {
    let live = true;
    call(api().GET('/api/v1/devices/me')).then(
      (result) => {
        if (live) setMe(result);
      },
      () => {
        if (live) setMe(null);
      },
    );
    return () => {
      live = false;
    };
  }, [ended]);

  if (me === 'loading') return <main id="content" className="shell-main" aria-busy="true" />;
  if (me === null) {
    return (
      <main id="content" className="shell-main device-page">
        <h1>{t('notPairedTitle')}</h1>
        {ended ? (
          <Alert tone="warning" live="alert">
            <span data-testid="device-ended">{t('ended')}</span>
          </Alert>
        ) : null}
        <p data-testid="device-not-paired">{t('notPaired')}</p>
      </main>
    );
  }
  return (
    <KitchenBoard
      key={me.deviceId}
      venueId={me.venueId}
      timeZone={me.venueTimezone}
      viewer={{ kind: 'device', name: me.name }}
      title={t('title', { venue: me.venueName, name: me.name })}
    />
  );
}
