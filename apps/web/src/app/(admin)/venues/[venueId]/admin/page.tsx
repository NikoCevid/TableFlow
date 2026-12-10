'use client';

import { Alert, Button, Icon, type IconName } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { ADMIN_ROUTES, useAdmin } from '../../../../../components/admin/admin-context.tsx';
import { ConfirmDialog } from '../../../../../components/admin/confirm-dialog.tsx';
import { useErrorText } from '../../../../../components/error-text.tsx';
import { type Venue, api, call, ifMatch } from '../../../../../lib/api.ts';
import { useResource } from '../../../../../lib/admin/use-resource.ts';
import { useVenueLive } from '../../../../../lib/use-venue-live.ts';
import { LiveStatus } from '../../../../../components/admin/live-status.tsx';
import { hasEnglish } from '../../../../../lib/admin/i18n-text.ts';

/** Waiting orders counted on the overview; more than this shows as "100+". */
const PENDING_COUNTED = 100;

/**
 * The venue right now, kept live (A-214, 4): the board's events make it read
 * its figures again. Analytics (Phase 9) come from their own API.
 */
export default function AdminOverviewPage() {
  const t = useTranslations();
  const to = useTranslations('admin.overview');
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const { state, reload } = useResource(async () => {
    const params = { path: { venueId } };
    const [orders, accepted, tables, menu] = await Promise.all([
      call(
        api().GET('/api/v1/venues/{venueId}/orders', {
          params: { ...params, query: { status: 'PENDING', limit: PENDING_COUNTED } },
        }),
      ),
      call(
        api().GET('/api/v1/venues/{venueId}/orders', {
          params: {
            ...params,
            query: { status: 'CONFIRMED,IN_PREPARATION,READY', limit: PENDING_COUNTED },
          },
        }),
      ),
      call(api().GET('/api/v1/venues/{venueId}/tables', { params })),
      call(api().GET('/api/v1/venues/{venueId}/menu', { params })),
    ]);
    const shown = (count: number, more: boolean) => (more ? `${String(count)}+` : String(count));
    const more = orders.nextCursor !== null;
    return {
      pending: shown(orders.items.length, more),
      accepted: shown(accepted.items.length, accepted.nextCursor !== null),
      tables: tables.filter((table) => table.active).length,
      tablesPaused: tables.filter((table) => table.active && !table.orderingEnabled).length,
      products: menu.products.filter((product) => product.active).length,
      soldOut: menu.products.filter((product) => product.active && !product.available).length,
      // A-194: from the catalogue or a copy without prices, hidden until priced.
      unpriced: menu.products.filter((product) => product.priceGross === 0).length,
      untranslated: menu.products.filter((product) => !hasEnglish(product.name)).length,
    };
  }, [venueId]);
  const live = useVenueLive(venueId, reload);

  return (
    <section>
      <div className="admin-section__head">
        <h2 className="admin-title">{to('title')}</h2>
        <LiveStatus connection={live} />
        <Link className="tf-button tf-button--secondary" href={ADMIN_ROUTES.orders(venueId)}>
          {t('admin.nav.orders')}
        </Link>
      </div>
      <OrderingSwitch />
      {state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {state.status === 'ready' ? (
        <dl className="stat-grid">
          <Stat
            label={to('pending')}
            value={state.value.pending}
            icon="bell"
            attention={state.value.pending !== '0'}
          />
          <Stat label={to('accepted')} value={state.value.accepted} icon="check" />
          <Stat
            label={to('tables')}
            icon="qr"
            value={String(state.value.tables)}
            note={
              state.value.tablesPaused === 0
                ? undefined
                : `${String(state.value.tablesPaused)} ${to('tablesPaused')}`
            }
          />
          <Stat
            label={to('products')}
            icon="offer"
            value={String(state.value.products)}
            note={
              state.value.soldOut === 0
                ? undefined
                : `${String(state.value.soldOut)} ${to('soldOut')}`
            }
          />
          {state.value.unpriced === 0 ? null : (
            <Stat
              label={to('unpriced')}
              icon="offer"
              value={String(state.value.unpriced)}
              attention
              link={{
                href: `${ADMIN_ROUTES.menu(venueId)}?filter=unpriced`,
                label: to('unpricedLink'),
              }}
            />
          )}
          {state.value.untranslated === 0 ? null : (
            <Stat
              label={to('untranslated')}
              icon="offer"
              value={String(state.value.untranslated)}
              link={{
                href: `${ADMIN_ROUTES.menu(venueId)}?filter=untranslated`,
                label: to('untranslatedLink'),
              }}
            />
          )}
        </dl>
      ) : null}
      <p className="muted">
        <Link href={ADMIN_ROUTES.analytics(venueId)}>{to('hint')}</Link>
      </p>
    </section>
  );
}

/** One count, in the look of the board's StatCard, kept as a term and its value. */
function Stat({
  label,
  value,
  icon,
  note,
  attention = false,
  link,
}: {
  readonly label: string;
  readonly value: string;
  readonly icon: IconName;
  readonly note?: string | undefined;
  readonly attention?: boolean;
  readonly link?: { readonly href: string; readonly label: string };
}) {
  return (
    <div className={`tf-stat admin-stat${attention ? ' tf-stat--attention' : ''}`}>
      <dt className="admin-stat__label">
        <span className="tf-stat__icon">
          <Icon name={icon} />
        </span>
        {label}
      </dt>
      <dd className="tf-stat__value">{value}</dd>
      {note === undefined ? null : <dd className="admin-stat__note">{note}</dd>}
      {link === undefined ? null : (
        <dd className="admin-stat__note">
          <Link href={link.href}>{link.label}</Link>
        </dd>
      )}
    </div>
  );
}

/**
 * Stops (or resumes) QR ordering for the whole venue: the operational fallback
 * when nobody can watch the board (A-172). Always asks first; the server
 * decides whether the user may (venue.ordering: the owner and the waiters,
 * A-213; never the platform).
 */
function OrderingSwitch() {
  const to = useTranslations('admin.overview');
  const t = useTranslations();
  const errorText = useErrorText();
  const { venueId, access } = useAdmin();
  const venue = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}', { params: { path: { venueId } } })),
    [venueId],
  );
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  if (venue.state.status === 'error') {
    return (
      <Alert tone="danger" live="alert">
        {errorText(venue.state.error)}
      </Alert>
    );
  }
  if (venue.state.status !== 'ready') return null;
  const current: Venue = venue.state.value;
  const enabled = current.orderingEnabled;

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await call(
        api().PUT('/api/v1/venues/{venueId}/ordering', {
          params: { path: { venueId }, header: { 'If-Match': ifMatch(current.version) } },
          body: { orderingEnabled: !enabled },
        }),
      );
      setAsking(false);
      venue.reload();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="tf-stack" data-testid="ordering-switch" data-enabled={String(enabled)}>
      {enabled ? null : (
        <Alert tone="warning" live="status">
          <strong>{to('pausedTitle')}</strong> {to('pausedBody')}
        </Alert>
      )}
      {access.permissions.includes('venue.ordering') ? (
        <div className="row-actions">
          <Button
            variant={enabled ? 'danger' : 'primary'}
            onClick={() => {
              setError(null);
              setAsking(true);
            }}
          >
            {enabled ? to('pause') : to('resume')}
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={asking}
        title={enabled ? to('pauseTitle') : to('resumeTitle')}
        body={enabled ? to('pauseBody') : to('resumeBody')}
        confirmLabel={enabled ? to('pauseConfirm') : to('resumeConfirm')}
        busy={busy}
        error={error}
        onConfirm={() => void confirm()}
        onClose={() => {
          if (!busy) setAsking(false);
        }}
      />
      {busy ? <span className="tf-visually-hidden">{t('common.loading')}</span> : null}
    </div>
  );
}
