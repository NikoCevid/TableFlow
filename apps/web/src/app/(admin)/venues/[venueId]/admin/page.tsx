'use client';

import { Alert } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ADMIN_ROUTES, useAdmin } from '../../../../../components/admin/admin-context.tsx';
import { useErrorText } from '../../../../../components/error-text.tsx';
import { api, call } from '../../../../../lib/api.ts';
import { useResource } from '../../../../../lib/admin/use-resource.ts';

/** Active orders counted on the overview; more than this shows as "100+". */
const ACTIVE_COUNTED = 100;

/** A snapshot of the venue right now. Analytics (Phase 9) come from their own API. */
export default function AdminOverviewPage() {
  const t = useTranslations();
  const to = useTranslations('admin.overview');
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const { state } = useResource(async () => {
    const params = { path: { venueId } };
    const [orders, tables, menu] = await Promise.all([
      call(
        api().GET('/api/v1/venues/{venueId}/orders', {
          params: { ...params, query: { active: 'true', limit: ACTIVE_COUNTED } },
        }),
      ),
      call(api().GET('/api/v1/venues/{venueId}/tables', { params })),
      call(api().GET('/api/v1/venues/{venueId}/menu', { params })),
    ]);
    const shown = (count: number, more: boolean) => (more ? `${String(count)}+` : String(count));
    const more = orders.nextCursor !== null;
    return {
      active: shown(orders.items.length, more),
      pending: shown(orders.items.filter((o) => o.status === 'PENDING').length, more),
      ready: shown(orders.items.filter((o) => o.status === 'READY').length, more),
      tables: tables.filter((table) => table.active).length,
      tablesPaused: tables.filter((table) => table.active && !table.orderingEnabled).length,
      products: menu.products.filter((product) => product.active).length,
      soldOut: menu.products.filter((product) => product.active && !product.available).length,
    };
  }, [venueId]);

  return (
    <section>
      <div className="admin-section__head">
        <h2>{to('title')}</h2>
        <Link className="tf-button tf-button--secondary" href={ADMIN_ROUTES.orders(venueId)}>
          {t('admin.nav.orders')}
        </Link>
      </div>
      {state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {state.status === 'ready' ? (
        <dl className="stat-grid">
          <Stat label={to('active')} value={state.value.active} />
          <Stat label={to('pending')} value={state.value.pending} />
          <Stat label={to('ready')} value={state.value.ready} />
          <Stat
            label={to('tables')}
            value={String(state.value.tables)}
            note={
              state.value.tablesPaused === 0
                ? undefined
                : `${String(state.value.tablesPaused)} ${to('tablesPaused')}`
            }
          />
          <Stat
            label={to('products')}
            value={String(state.value.products)}
            note={
              state.value.soldOut === 0
                ? undefined
                : `${String(state.value.soldOut)} ${to('soldOut')}`
            }
          />
        </dl>
      ) : null}
      <p className="muted">
        <Link href={ADMIN_ROUTES.analytics(venueId)}>{to('hint')}</Link>
      </p>
    </section>
  );
}

function Stat({
  label,
  value,
  note,
}: {
  readonly label: string;
  readonly value: string;
  readonly note?: string | undefined;
}) {
  return (
    <div className="tf-card">
      <dt>{label}</dt>
      <dd className="stat">{value}</dd>
      {note === undefined ? null : <dd className="muted">{note}</dd>}
    </div>
  );
}
