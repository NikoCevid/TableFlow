'use client';

import { ApiError } from '@tableflow/api-client';
import { ORDER_STATUSES } from '@tableflow/types';
import { Alert, Badge, Button, Dialog } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useEffect, useRef, useState } from 'react';
import { useAdmin } from '../../../../../../components/admin/admin-context.tsx';
import {
  type CancelChoice,
  CancelDialog,
  cancelTransitionBody,
} from '../../../../../../components/board/cancel-dialog.tsx';
import { useErrorText } from '../../../../../../components/error-text.tsx';
import { type StaffOrder, api, call, ifMatch } from '../../../../../../lib/api.ts';
import {
  NO_ORDER_FILTERS,
  type OrderFilters,
  isOrderStatus,
  ordersQuery,
} from '../../../../../../lib/admin/orders-query.ts';
import { useResource } from '../../../../../../lib/admin/use-resource.ts';
import { isOrderOrTableEvent, useVenueLive } from '../../../../../../lib/use-venue-live.ts';
import { LiveStatus } from '../../../../../../components/admin/live-status.tsx';
import { useFormat } from '../../../../../../lib/use-format.ts';
import { formText } from '../../../../../../lib/form.ts';
import { DEFAULT_TIME_ZONE } from '../../../../../../i18n/locales.ts';
import { snapshotName } from '../../../../../../lib/guest/text.ts';
import { useMenuLocale } from '../../../../../../lib/guest/use-locale.ts';

export default function AdminOrdersPage() {
  const { displayMoney, displayTime, displayDay } = useFormat();
  const t = useTranslations();
  const to = useTranslations('admin.orders');
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const [filters, setFilters] = useState<OrderFilters>(NO_ORDER_FILTERS);
  // Further pages, tagged with the filters they were loaded for: a page that
  // arrives after the filters changed is never mixed into the new list.
  const [extra, setExtra] = useState<{
    filters: OrderFilters;
    items: StaffOrder[];
    cursor: string | null;
  } | null>(null);
  const [moreError, setMoreError] = useState<unknown>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const context = useResource(async () => {
    const params = { path: { venueId } };
    const [venue, tables] = await Promise.all([
      call(api().GET('/api/v1/venues/{venueId}', { params })),
      call(api().GET('/api/v1/venues/{venueId}/tables', { params })),
    ]);
    return { timeZone: venue.timezone, tables };
  }, [venueId]);
  const { state, reload } = useResource(
    () =>
      call(
        api().GET('/api/v1/venues/{venueId}/orders', {
          params: { path: { venueId }, query: ordersQuery(filters, null) },
        }),
      ),
    [venueId, filters],
  );

  const timeZone =
    context.state.status === 'ready' ? context.state.value.timeZone : DEFAULT_TIME_ZONE;
  const tables = context.state.status === 'ready' ? context.state.value.tables : [];
  // A-214, 4: the list follows the venue live (the first page is read again;
  // an order that moved meanwhile is shown once, as the first page has it).
  const [liveRevision, setLiveRevision] = useState(0);
  const live = useVenueLive(
    venueId,
    () => {
      reload();
      setLiveRevision((n) => n + 1);
    },
    { filter: isOrderOrTableEvent },
  );
  const first = state.status === 'ready' ? state.value : null;
  const more = extra?.filters === filters ? extra : null;
  const firstIds = new Set(first?.items.map((order) => order.id) ?? []);
  const items =
    first === null
      ? []
      : [...first.items, ...(more?.items ?? []).filter((order) => !firstIds.has(order.id))];
  const nextCursor = more === null ? (first?.nextCursor ?? null) : more.cursor;

  const apply = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const status = formText(form, 'status');
    setExtra(null);
    setMoreError(null);
    setFilters({
      status: isOrderStatus(status) ? status : '',
      unaccepted: form.get('unaccepted') === 'on',
      businessDate: formText(form, 'businessDate'),
      tableId: formText(form, 'tableId'),
    });
  };

  const loadMore = async () => {
    if (nextCursor === null) return;
    const requested = filters;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await call(
        api().GET('/api/v1/venues/{venueId}/orders', {
          params: { path: { venueId }, query: ordersQuery(requested, nextCursor) },
        }),
      );
      setExtra((current) =>
        current !== null && current.filters !== requested
          ? current
          : {
              filters: requested,
              items: [...(current?.filters === requested ? current.items : []), ...page.items],
              cursor: page.nextCursor,
            },
      );
    } catch (error) {
      setMoreError(error);
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <section>
      <div className="admin-section__head">
        <h2 className="admin-title">{to('title')}</h2>
        <LiveStatus connection={live} />
      </div>
      <p className="muted">{to('notReceipt')}</p>
      <form
        className="form-grid admin-section admin-filters"
        onSubmit={apply}
        aria-label={to('filter')}
      >
        <label className="tf-field">
          <span className="tf-field__label">{to('status')}</span>
          <select className="tf-select" name="status" defaultValue={filters.status}>
            <option value="">{to('allStatuses')}</option>
            {ORDER_STATUSES.map((status) => (
              <option key={status} value={status}>
                {t(`board.status.${status}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="tf-field">
          <span className="tf-field__label">{to('day')}</span>
          <input
            className="tf-input"
            type="date"
            name="businessDate"
            defaultValue={filters.businessDate}
          />
        </label>
        <label className="tf-field">
          <span className="tf-field__label">{to('table')}</span>
          <select className="tf-select" name="tableId" defaultValue={filters.tableId}>
            <option value="">{to('allTables')}</option>
            {tables.map((table) => (
              <option key={table.id} value={table.id}>
                {table.number}
                {table.name === null ? '' : ` · ${table.name}`}
              </option>
            ))}
          </select>
        </label>
        <label className="checkbox">
          <input type="checkbox" name="unaccepted" defaultChecked={filters.unaccepted} />
          {to('unacceptedOnly')}
        </label>
        <div>
          <Button type="submit">{to('filter')}</Button>
        </div>
      </form>

      {state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {first !== null && items.length === 0 ? <p>{to('empty')}</p> : null}
      {items.length > 0 ? (
        <table className="tf-table">
          <thead>
            <tr>
              <th scope="col">{to('number')}</th>
              <th scope="col">{to('time')}</th>
              <th scope="col">{to('table')}</th>
              <th scope="col">{to('status')}</th>
              <th scope="col" className="num">
                {to('total')}
              </th>
              <th scope="col">{t('common.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((order) => (
              <tr
                key={order.id}
                data-testid="admin-order-row"
                data-order-id={order.id}
                data-order-number={order.number}
              >
                <th scope="row">
                  #{order.number}{' '}
                  <span className="admin-cell__sub">{displayDay(order.businessDate)}</span>
                </th>
                <td>{displayTime(order.createdAt, timeZone)}</td>
                <td>{order.table.number}</td>
                <td>
                  <Badge tone={order.status === 'CANCELLED' ? 'warning' : 'accent'}>
                    {t(`board.status.${order.status}`)}
                  </Badge>
                </td>
                <td className="num">{displayMoney(order.totalGross, order.currency)}</td>
                <td>
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setOpenId(order.id);
                    }}
                  >
                    {to('details')}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {moreError === null ? null : (
        <Alert tone="danger" live="alert">
          {errorText(moreError)}
        </Alert>
      )}
      {nextCursor === null ? null : (
        <p>
          <Button variant="secondary" busy={loadingMore} onClick={() => void loadMore()}>
            {t('common.more')}
          </Button>
        </p>
      )}
      <OrderDetail
        orderId={openId}
        timeZone={timeZone}
        revision={liveRevision}
        onClose={() => {
          setOpenId(null);
        }}
        onChanged={() => {
          setExtra(null);
          reload();
        }}
      />
    </section>
  );
}

function OrderDetail({
  orderId,
  timeZone,
  revision,
  onClose,
  onChanged,
}: {
  readonly orderId: string | null;
  readonly timeZone: string;
  /** Moves when the venue changed (A-214, 4): the open order is read again. */
  readonly revision: number;
  readonly onClose: () => void;
  readonly onChanged: () => void;
}) {
  const locale = useMenuLocale();
  const { displayMoney, displayTime, displayDay } = useFormat();
  const t = useTranslations();
  const to = useTranslations('admin.orders');
  const tb = useTranslations('board');
  const errorText = useErrorText();
  const { venueId, access } = useAdmin();
  const { state, reload } = useResource(
    () =>
      orderId === null
        ? Promise.resolve(null)
        : call(
            api().GET('/api/v1/venues/{venueId}/orders/{orderId}', {
              params: { path: { venueId, orderId } },
            }),
          ),
    [venueId, orderId],
  );
  // Read again when the venue changed; not on the first render (it was just read).
  const seenRevision = useRef(revision);
  useEffect(() => {
    if (seenRevision.current === revision) return;
    seenRevision.current = revision;
    reload();
  }, [revision, reload]);
  const [cancelling, setCancelling] = useState<StaffOrder | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [redacting, setRedacting] = useState(false);
  const [redacted, setRedacted] = useState(false);
  const order = state.status === 'ready' ? state.value : null;
  // A-201 part 4: the OWNER only (A-213); the server decides again.
  const mayRedact = access.permissions.includes('order.notes.redact');
  const hasNotes =
    order !== null && (order.guestNote !== null || order.items.some((item) => item.note !== null));

  const close = () => {
    setFailure(null);
    setRedacted(false);
    onClose();
  };

  const redactNotes = async (target: StaffOrder) => {
    setBusy(true);
    setFailure(null);
    try {
      await call(
        api().POST('/api/v1/venues/{venueId}/orders/{orderId}/notes/redact', {
          params: { path: { venueId, orderId: target.id } },
        }),
      );
      setRedacted(true);
      onChanged();
    } catch (error) {
      setFailure(errorText(error));
    } finally {
      setRedacting(false);
      setBusy(false);
      reload();
    }
  };

  const cancel = async (target: StaffOrder, choice: CancelChoice) => {
    setBusy(true);
    setFailure(null);
    try {
      await call(
        api().POST('/api/v1/venues/{venueId}/orders/{orderId}/transitions', {
          params: {
            path: { venueId, orderId: target.id },
            header: { 'If-Match': ifMatch(target.version) },
          },
          body: cancelTransitionBody(choice),
        }),
      );
      setCancelling(null);
      onChanged();
    } catch (error) {
      setCancelling(null);
      setFailure(
        error instanceof ApiError && error.code === 'VERSION_CONFLICT'
          ? t('common.conflict')
          : errorText(error),
      );
    } finally {
      setBusy(false);
      reload();
    }
  };

  const actorName = (entry: NonNullable<StaffOrder['history']>[number]) => {
    if (entry.actorType === 'GUEST') return to('guest');
    if (entry.actorType === 'SYSTEM') return to('system');
    return entry.actor?.name ?? to('system');
  };

  return (
    <>
      <Dialog
        open={orderId !== null && cancelling === null && !redacting}
        title={order === null ? to('details') : tb('order', { number: order.number })}
        onClose={close}
        actions={
          <>
            {mayRedact && hasNotes ? (
              <Button
                variant="secondary"
                data-testid="redact-notes"
                onClick={() => {
                  setRedacting(true);
                }}
              >
                {to('notesRedact')}
              </Button>
            ) : null}
            {order?.allowedTransitions.includes('CANCELLED') === true ? (
              <Button
                variant="danger"
                onClick={() => {
                  setCancelling(order);
                }}
              >
                {order.status === 'PENDING'
                  ? tb('action.CANCELLED_PENDING')
                  : tb('action.CANCELLED')}
              </Button>
            ) : null}
            <Button variant="secondary" onClick={close}>
              {t('common.close')}
            </Button>
          </>
        }
      >
        {state.status === 'error' ? (
          <Alert tone="danger" live="alert">
            {errorText(state.error)}
          </Alert>
        ) : null}
        {order === null ? (
          state.status === 'error' ? null : (
            <p role="status">{t('common.loading')}</p>
          )
        ) : (
          <div className="tf-stack" data-testid="admin-order-detail">
            {failure === null ? null : (
              <Alert tone="danger" live="alert">
                {failure}
              </Alert>
            )}
            {redacted ? (
              <Alert tone="success" live="status">
                {to('notesRedactDone')}
              </Alert>
            ) : null}
            <p>
              {tb('table', { number: order.table.number })} · {displayDay(order.businessDate)} ·{' '}
              <strong>{t(`board.status.${order.status}`)}</strong>
            </p>
            <h3>{tb('items')}</h3>
            <ul className="tf-stack">
              {order.items.map((item) => (
                <li key={item.id}>
                  {item.quantity} × {snapshotName(item.productName, item.productNameI18n, locale)}
                  {item.modifiers.length === 0
                    ? null
                    : ` (${item.modifiers.map((m) => snapshotName(m.name, m.nameI18n, locale)).join(', ')})`}{' '}
                  · {displayMoney(item.lineTotalGross, order.currency)}
                  {item.note === null ? null : (
                    <span className="line-note" data-testid="line-note">
                      {tb('lineNote')}: {item.note}
                    </span>
                  )}
                </li>
              ))}
            </ul>
            <p>
              {tb('total')}: <strong>{displayMoney(order.totalGross, order.currency)}</strong>
            </p>
            {order.guestNote === null ? null : (
              <p className="line-note">
                {tb('note')}: {order.guestNote}
              </p>
            )}
            {order.notesRedactionReason === null ? null : (
              <p className="muted" data-testid="notes-redacted">
                {tb(`notesRedacted.${order.notesRedactionReason}`)}
              </p>
            )}
            {order.cancelReasonCode === null ? null : (
              <p>
                {tb('cancelCode')}: {t(`cancelReason.${order.cancelReasonCode}`)}
              </p>
            )}
            {order.cancelReason === null ? null : (
              <p>
                {tb('cancelReason')}: {order.cancelReason}
              </p>
            )}
            <h3>{to('history')}</h3>
            <ol className="tf-stack">
              {(order.history ?? []).map((entry, index) => (
                <li key={`${entry.createdAt}-${String(index)}`}>
                  {displayTime(entry.createdAt, timeZone)} · {t(`board.status.${entry.toStatus}`)} ·{' '}
                  {actorName(entry)}
                  {entry.reason === null ? null : ` · ${entry.reason}`}
                </li>
              ))}
            </ol>
            <p className="muted">{to('notReceipt')}</p>
          </div>
        )}
      </Dialog>
      <Dialog
        open={redacting && order !== null}
        title={
          order === null ? to('notesRedact') : to('notesRedactTitle', { number: order.number })
        }
        onClose={() => {
          setRedacting(false);
        }}
        actions={
          <>
            <Button
              variant="danger"
              busy={busy}
              data-testid="redact-notes-confirm"
              onClick={() => {
                if (order !== null) void redactNotes(order);
              }}
            >
              {to('notesRedactConfirm')}
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setRedacting(false);
              }}
            >
              {t('common.cancel')}
            </Button>
          </>
        }
      >
        <p>{to('notesRedactBody')}</p>
      </Dialog>
      <CancelDialog
        order={cancelling}
        busy={busy}
        onConfirm={(target, choice) => void cancel(target, choice)}
        onClose={() => {
          setCancelling(null);
        }}
      />
    </>
  );
}
