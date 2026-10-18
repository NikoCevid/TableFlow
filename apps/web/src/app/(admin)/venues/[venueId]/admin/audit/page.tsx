'use client';

import { Alert, Button, Dialog } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { useAdmin } from '../../../../../../components/admin/admin-context.tsx';
import { useErrorText } from '../../../../../../components/error-text.tsx';
import { AUDIT_FAMILIES, actionParts } from '../../../../../../lib/admin/analytics.ts';
import { useResource } from '../../../../../../lib/admin/use-resource.ts';
import { type AuditEntry, api, call } from '../../../../../../lib/api.ts';
import { displayDateTime } from '../../../../../../lib/format.ts';
import { formText } from '../../../../../../lib/form.ts';
import { DEFAULT_TIME_ZONE } from '../../../../../../i18n/locales.ts';

const PAGE_SIZE = 50;

interface Filters {
  readonly action: string;
  readonly from: string;
  readonly to: string;
}

const NO_FILTERS: Filters = { action: '', from: '', to: '' };

function auditQuery(filters: Filters, cursor: string | null) {
  return {
    limit: PAGE_SIZE,
    ...(filters.action === '' ? {} : { action: filters.action }),
    ...(filters.from === '' ? {} : { from: filters.from }),
    ...(filters.to === '' ? {} : { to: filters.to }),
    ...(cursor === null ? {} : { cursor }),
  };
}

/** Who changed what in the venue. Read-only, newest first. */
export default function AuditPage() {
  const t = useTranslations();
  const tl = useTranslations('admin.audit');
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  // Further pages, tagged with the filters they were loaded for.
  const [extra, setExtra] = useState<{
    filters: Filters;
    items: AuditEntry[];
    cursor: string | null;
  } | null>(null);
  const [moreError, setMoreError] = useState<unknown>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<AuditEntry | null>(null);

  const venue = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}', { params: { path: { venueId } } })),
    [venueId],
  );
  const timeZone = venue.state.status === 'ready' ? venue.state.value.timezone : DEFAULT_TIME_ZONE;
  const { state } = useResource(
    () =>
      call(
        api().GET('/api/v1/venues/{venueId}/audit', {
          params: { path: { venueId }, query: auditQuery(filters, null) },
        }),
      ),
    [venueId, filters],
  );
  const first = state.status === 'ready' ? state.value : null;
  const more = extra?.filters === filters ? extra : null;
  const items = first === null ? [] : [...first.items, ...(more?.items ?? [])];
  const nextCursor = more === null ? (first?.nextCursor ?? null) : more.cursor;

  const apply = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const action = formText(form, 'action');
    setExtra(null);
    setMoreError(null);
    setFilters({
      action: (AUDIT_FAMILIES as readonly string[]).includes(action) ? action : '',
      from: formText(form, 'from'),
      to: formText(form, 'to'),
    });
  };

  const loadMore = async () => {
    if (nextCursor === null) return;
    const requested = filters;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await call(
        api().GET('/api/v1/venues/{venueId}/audit', {
          params: { path: { venueId }, query: auditQuery(requested, nextCursor) },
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

  const label = (action: string) => {
    const { family, verb } = actionParts(action);
    const familyKey = `families.${family}`;
    const verbKey = `verbs.${verb}`;
    if (!tl.has(familyKey)) return action;
    return verb !== '' && tl.has(verbKey)
      ? `${tl(familyKey)}: ${tl(verbKey)}`
      : `${tl(familyKey)}: ${verb}`;
  };
  const who = (entry: AuditEntry) =>
    entry.actor?.name ??
    (entry.actorType === 'STAFF' ? tl('formerMember') : tl(`actor.${entry.actorType}`));

  return (
    <section>
      <div className="admin-section__head">
        <h2>{tl('title')}</h2>
      </div>
      <p className="muted">{tl('intro')}</p>
      <form className="form-grid admin-section" onSubmit={apply} aria-label={tl('show')}>
        <label className="tf-field">
          <span className="tf-field__label">{tl('family')}</span>
          <select className="tf-select" name="action" defaultValue={filters.action}>
            <option value="">{tl('allFamilies')}</option>
            {AUDIT_FAMILIES.map((family) => (
              <option key={family} value={family}>
                {tl(`families.${family}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="tf-field">
          <span className="tf-field__label">{tl('from')}</span>
          <input className="tf-input" type="date" name="from" defaultValue={filters.from} />
        </label>
        <label className="tf-field">
          <span className="tf-field__label">{tl('to')}</span>
          <input className="tf-input" type="date" name="to" defaultValue={filters.to} />
        </label>
        <div className="tf-field">
          <span className="tf-field__label" aria-hidden="true">
            &nbsp;
          </span>
          <Button type="submit">{tl('show')}</Button>
        </div>
      </form>

      {state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {first !== null && items.length === 0 ? <p>{tl('empty')}</p> : null}
      {items.length > 0 ? (
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">{tl('time')}</th>
              <th scope="col">{tl('who')}</th>
              <th scope="col">{tl('what')}</th>
              <th scope="col">{t('common.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((entry) => (
              <tr key={entry.id} data-testid="audit-row" data-action={entry.action}>
                <td>{displayDateTime(entry.createdAt, timeZone)}</td>
                <td>{who(entry)}</td>
                <th scope="row">{label(entry.action)}</th>
                <td>
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setOpen(entry);
                    }}
                  >
                    {tl('details')}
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

      <Dialog
        open={open !== null}
        title={open === null ? '' : label(open.action)}
        onClose={() => {
          setOpen(null);
        }}
        actions={
          <Button
            variant="secondary"
            onClick={() => {
              setOpen(null);
            }}
          >
            {t('common.close')}
          </Button>
        }
      >
        {open === null ? null : (
          <div className="tf-stack" data-testid="audit-detail">
            <p>
              {displayDateTime(open.createdAt, timeZone)} · {who(open)}
            </p>
            <div className="audit-diff">
              <Snapshot title={tl('before')} value={open.before} empty={tl('nothing')} />
              <Snapshot title={tl('after')} value={open.after} empty={tl('nothing')} />
            </div>
            {open.requestId === null ? null : (
              <p className="muted">{tl('requestId', { id: open.requestId })}</p>
            )}
          </div>
        )}
      </Dialog>
    </section>
  );
}

/** A recorded value, shown as text (never as HTML). */
function Snapshot({
  title,
  value,
  empty,
}: {
  readonly title: string;
  readonly value: unknown;
  readonly empty: string;
}) {
  const text = value === null || value === undefined ? empty : JSON.stringify(value, null, 2);
  return (
    <figure className="tf-stack" style={{ margin: 0 }}>
      <figcaption>
        <strong>{title}</strong>
      </figcaption>
      {/* Focusable: it may scroll, and keyboard users must be able to scroll it. */}
      <pre tabIndex={0} aria-label={title}>
        {text}
      </pre>
    </figure>
  );
}
