'use client';

import { Wordmark } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { api, call } from '../../lib/api.ts';
import { legalHome } from '../../lib/navigation.ts';

/**
 * The logo of a legal page (A-223, 2): home for whoever reads it, as the API
 * knows them from their session (lib/navigation.ts legalHome). Until the API
 * has answered, and for anyone without a staff session, the guest's menu.
 */
export function LegalHomeLink() {
  const t = useTranslations('legal.home');
  const [home, setHome] = useState(() => legalHome(null));
  useEffect(() => {
    let left = false;
    call(api().GET('/api/v1/auth/me')).then(
      (me) => {
        if (!left) setHome(legalHome(me));
      },
      // No staff session (or no answer): the guest's way stays.
      () => undefined,
    );
    return () => {
      left = true;
    };
  }, []);
  return (
    <Link
      href={home.href}
      className="legal-top__home"
      aria-label={t(home.kind)}
      data-testid="legal-home"
      data-kind={home.kind}
    >
      <Wordmark name="TableFlow" />
    </Link>
  );
}
