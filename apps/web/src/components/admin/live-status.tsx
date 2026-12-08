'use client';

import { useTranslations } from 'next-intl';
import type { ConnectionState } from '../../lib/use-realtime-socket.ts';

/**
 * "Uživo" while the venue's events arrive; otherwise that the page reads
 * again every 15 s (A-214, 4). The same words and look as the board's pill.
 */
export function LiveStatus({ connection }: { readonly connection: ConnectionState }) {
  const t = useTranslations('board.connection');
  return (
    <span
      className={`connection connection--${connection}`}
      role="status"
      data-testid="live-status"
    >
      {t(connection)}
    </span>
  );
}
