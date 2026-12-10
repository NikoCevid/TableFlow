'use client';

import { Alert, Button, Chip } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { useAdmin } from '../../../../../../components/admin/admin-context.tsx';
import { useErrorText } from '../../../../../../components/error-text.tsx';
import {
  PERIOD_PRESETS,
  type Period,
  type PeriodPreset,
  busiestHours,
  hourLabel,
  isValidPeriod,
  presetPeriod,
} from '../../../../../../lib/admin/analytics.ts';
import { useResource } from '../../../../../../lib/admin/use-resource.ts';
import { type AnalyticsView, type Venue, api, call } from '../../../../../../lib/api.ts';
import { useFormat } from '../../../../../../lib/use-format.ts';
import { formText } from '../../../../../../lib/form.ts';

/** Minutes after midnight as "05:00". */
const clock = (minutes: number) =>
  `${String(Math.trunc(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

export default function AnalyticsPage() {
  const t = useTranslations();
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const venue = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}', { params: { path: { venueId } } })),
    [venueId],
  );
  return (
    <section>
      <div className="admin-section__head">
        <h2 className="admin-title">{t('admin.analytics.title')}</h2>
      </div>
      {venue.state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
      {venue.state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(venue.state.error)}
        </Alert>
      ) : null}
      {venue.state.status === 'ready' ? <Report venue={venue.state.value} /> : null}
    </section>
  );
}

function Report({ venue }: { readonly venue: Venue }) {
  const ta = useTranslations('admin.analytics');
  const t = useTranslations();
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  // Business days of the venue: its zone and its cut-off decide what "today" is.
  // Read the clock when a preset is chosen: a page left open past the cut-off
  // must not call yesterday "today".
  const periodOf = (preset: PeriodPreset) =>
    presetPeriod(preset, new Date(), venue.timezone, venue.businessDayCutoffMinutes);
  const [preset, setPreset] = useState<PeriodPreset | null>('today');
  const [period, setPeriod] = useState<Period>(() => periodOf('today'));
  const [periodError, setPeriodError] = useState(false);
  const report = useResource(
    () =>
      call(
        api().GET('/api/v1/venues/{venueId}/analytics', {
          params: { path: { venueId }, query: period },
        }),
      ),
    [venueId, period.from, period.to],
  );

  const choose = (next: PeriodPreset) => {
    setPreset(next);
    setPeriodError(false);
    setPeriod(periodOf(next));
  };

  const custom = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const next = { from: formText(form, 'from'), to: formText(form, 'to') };
    if (!isValidPeriod(next)) {
      setPeriodError(true);
      return;
    }
    setPeriodError(false);
    setPreset(null);
    setPeriod(next);
  };

  return (
    <div className="tf-stack">
      <div className="tf-card tf-stack">
        <div className="row-actions" role="group" aria-label={ta('period')}>
          {PERIOD_PRESETS.map((name) => (
            <Chip
              key={name}
              pressed={preset === name}
              onClick={() => {
                choose(name);
              }}
            >
              {ta(`presets.${name}`)}
            </Chip>
          ))}
        </div>
        <form
          className="form-grid"
          onSubmit={custom}
          key={`${period.from}-${period.to}`}
          aria-label={ta('period')}
        >
          <label className="tf-field">
            <span className="tf-field__label">{ta('from')}</span>
            <input className="tf-input" type="date" name="from" defaultValue={period.from} />
          </label>
          <label className="tf-field">
            <span className="tf-field__label">{ta('to')}</span>
            <input className="tf-input" type="date" name="to" defaultValue={period.to} />
          </label>
          <div className="tf-field">
            <span className="tf-field__label" aria-hidden="true">
              &nbsp;
            </span>
            <Button type="submit" variant="secondary">
              {ta('show')}
            </Button>
          </div>
        </form>
        {periodError ? (
          <Alert tone="warning" live="alert">
            {ta('invalidPeriod')}
          </Alert>
        ) : null}
        <p className="muted">
          {ta('businessDayNote', { time: clock(venue.businessDayCutoffMinutes) })}
        </p>
      </div>

      {report.state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
      {report.state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(report.state.error)}
        </Alert>
      ) : null}
      {report.state.status === 'ready' ? (
        <Figures data={report.state.value} timeZone={venue.timezone} onRefresh={report.reload} />
      ) : null}
    </div>
  );
}

function Figures({
  data,
  timeZone,
  onRefresh,
}: {
  readonly data: AnalyticsView;
  readonly timeZone: string;
  readonly onRefresh: () => void;
}) {
  const { displayMoney, displayDateTime, displayDay } = useFormat();
  const ta = useTranslations('admin.analytics');
  const money = (amount: number) => displayMoney(amount, data.currency);
  const busiest = busiestHours(data.hours);
  const maxOrders = Math.max(1, ...data.hours.map((entry) => entry.orders));

  return (
    <div className="tf-stack" data-testid="analytics-report">
      {data.pending ? (
        <Alert tone="info" live="status">
          {ta('pending')}{' '}
          <Button variant="secondary" onClick={onRefresh}>
            {ta('refresh')}
          </Button>
        </Alert>
      ) : null}
      <p className="muted">
        {data.computedAt === null
          ? ta('notComputed')
          : ta('computedAt', { time: displayDateTime(data.computedAt, timeZone) })}
      </p>

      <dl className="stat-grid">
        <Stat label={ta('ordersPlaced')} value={String(data.ordersPlaced)} testId="stat-placed" />
        <Stat label={ta('ordersCancelled')} value={String(data.ordersCancelled)} />
        <Stat label={ta('ordersAccepted')} value={String(data.ordersAccepted)} />
        {/* Delivered by "Dovršeno" (A-212 C); within the accepted, never beside them. */}
        <Stat
          label={ta('ordersDelivered')}
          value={String(data.ordersDelivered)}
          testId="stat-delivered"
        />
        <Stat label={ta('total')} value={money(data.totalGross)} testId="stat-total" />
        <Stat
          label={ta('average')}
          value={data.averageGross === null ? ta('none') : money(data.averageGross)}
          testId="stat-average"
        />
      </dl>
      <p className="muted">{ta('notReceipt')}</p>

      <section className="admin-section" aria-labelledby="analytics-hours">
        <h3 id="analytics-hours">{ta('hours')}</h3>
        {data.ordersPlaced === 0 ? (
          <p>{ta('noOrders')}</p>
        ) : (
          <>
            <p>{ta('busiest', { hours: busiest.map(hourLabel).join(', ') })}</p>
            {/* The picture; the same numbers are in the table below it. */}
            <div className="hour-chart" aria-hidden="true">
              {data.hours.map((entry) => (
                <div key={entry.hour} className="hour-chart__col">
                  <span className="hour-chart__tip">
                    {hourLabel(entry.hour)}: {entry.orders}
                  </span>
                  <span
                    className="hour-chart__bar"
                    style={{ height: `${String((entry.orders / maxOrders) * 100)}%` }}
                  />
                </div>
              ))}
            </div>
            <div className="hour-chart__axis" aria-hidden="true">
              {data.hours.map((entry) => (
                <span key={entry.hour}>
                  {entry.hour % 3 === 0 ? String(entry.hour).padStart(2, '0') : ''}
                </span>
              ))}
            </div>
            <details>
              <summary>{ta('hoursCaption')}</summary>
              <table className="tf-table">
                <caption className="tf-visually-hidden">{ta('hoursCaption')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{ta('hour')}</th>
                    <th scope="col">{ta('orders')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.hours
                    .filter((entry) => entry.orders > 0)
                    .map((entry) => (
                      <tr key={entry.hour}>
                        <th scope="row">{hourLabel(entry.hour)}</th>
                        <td>{entry.orders}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </details>
          </>
        )}
      </section>

      <section className="admin-section" aria-labelledby="analytics-products">
        <h3 id="analytics-products">{ta('topProducts')}</h3>
        {data.topProducts.length === 0 ? (
          <p>{ta('noProducts')}</p>
        ) : (
          <table className="tf-table" data-testid="top-products">
            <thead>
              <tr>
                <th scope="col">{ta('product')}</th>
                <th scope="col">{ta('quantity')}</th>
                <th scope="col">{ta('productTotal')}</th>
              </tr>
            </thead>
            <tbody>
              {data.topProducts.map((product) => (
                <tr key={product.productId}>
                  <th scope="row">{product.name}</th>
                  <td>{product.quantity}</td>
                  <td>{money(product.totalGross)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {data.days.length > 1 ? (
        <section className="admin-section" aria-labelledby="analytics-days">
          <h3 id="analytics-days">{ta('days')}</h3>
          <table className="tf-table">
            <thead>
              <tr>
                <th scope="col">{ta('day')}</th>
                <th scope="col">{ta('ordersPlaced')}</th>
                <th scope="col">{ta('ordersCancelled')}</th>
                <th scope="col">{ta('total')}</th>
              </tr>
            </thead>
            <tbody>
              {data.days.map((day) => (
                <tr key={day.businessDate}>
                  <th scope="row">{displayDay(day.businessDate)}</th>
                  <td>{day.ordersPlaced}</td>
                  <td>{day.ordersCancelled}</td>
                  <td>{money(day.totalGross)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
    </div>
  );
}

/** One figure, in the look of the board's StatCard, kept as a term and its value. */
function Stat({
  label,
  value,
  testId,
}: {
  readonly label: string;
  readonly value: string;
  readonly testId?: string;
}) {
  return (
    <div className="tf-stat admin-stat" data-testid={testId}>
      <dt className="admin-stat__label">{label}</dt>
      <dd className="tf-stat__value">{value}</dd>
    </div>
  );
}
