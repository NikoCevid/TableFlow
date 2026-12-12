'use client';

import { Alert, Button, Dialog } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { useAdmin } from '../../../../../../components/admin/admin-context.tsx';
import { useErrorText } from '../../../../../../components/error-text.tsx';
import { useAuditStory } from '../../../../../../components/admin/use-audit-story.ts';
import { useAuditText } from '../../../../../../components/admin/use-audit-text.ts';
import type { AuditScope } from '@tableflow/shared';
import { AUDIT_FAMILIES } from '../../../../../../lib/admin/analytics.ts';
import { useResource } from '../../../../../../lib/admin/use-resource.ts';
import { type AuditEntry, api, call } from '../../../../../../lib/api.ts';
import { useFormat } from '../../../../../../lib/use-format.ts';
import { formText } from '../../../../../../lib/form.ts';
import { DEFAULT_TIME_ZONE } from '../../../../../../i18n/locales.ts';

const PAGE_SIZE = 50;

interface Filters {
  readonly action: string;
  readonly from: string;
  readonly to: string;
  /** A-223, 5: "Važno" (the default) or "Sve". */
  readonly scope: AuditScope;
}

const NO_FILTERS: Filters = { action: '', from: '', to: '', scope: 'important' };

function auditQuery(filters: Filters, cursor: string | null) {
  return {
    limit: PAGE_SIZE,
    scope: filters.scope,
    ...(filters.action === '' ? {} : { action: filters.action }),
    ...(filters.from === '' ? {} : { from: filters.from }),
    ...(filters.to === '' ? {} : { to: filters.to }),
    ...(cursor === null ? {} : { cursor }),
  };
}

/**
 * Who changed what in the venue, in sentences (A-223, 5). Read-only, newest
 * first; the important entries unless the owner asks for all. An entry opens
 * on its changes in words ("Cijena: 1,50 € → 1,70 €"): never JSON, an id, the
 * request's mark or anything about the device.
 */
export default function AuditPage() {
  const { displayDateTime } = useFormat();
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
  const currency = venue.state.status === 'ready' ? venue.state.value.currency : 'EUR';
  const story = useAuditStory(currency);
  const tr = useTranslations('admin.audit.story.roles');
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
    setFilters((current) => ({
      action: (AUDIT_FAMILIES as readonly string[]).includes(action) ? action : '',
      from: formText(form, 'from'),
      to: formText(form, 'to'),
      scope: current.scope,
    }));
  };
  const chooseScope = (scope: AuditScope) => {
    setExtra(null);
    setMoreError(null);
    setFilters((current) => (current.scope === scope ? current : { ...current, scope }));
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

  const { who } = useAuditText();
  // "Ivana (vlasnik)": the name, and the roles in the venue now.
  const whoWithRole = (entry: AuditEntry) => {
    const name = who(entry);
    const roles = (entry.actor?.roles ?? []).map((role) => tr(role)).join(', ');
    return entry.actorType === 'STAFF' && roles !== '' ? tl('whoRole', { name, roles }) : name;
  };
  const openStory = open === null ? null : story(open);

  return (
    <section>
      <div className="admin-section__head">
        <h2 className="admin-title">{tl('title')}</h2>
      </div>
      <p className="muted">{tl('intro')}</p>
      <div className="audit-scope">
        <div role="group" aria-label={tl('scope')} className="audit-scope__options">
          {(['important', 'all'] as const).map((scope) => (
            <button
              key={scope}
              type="button"
              className="tf-chip"
              aria-pressed={filters.scope === scope}
              data-testid={`audit-scope-${scope}`}
              onClick={() => {
                chooseScope(scope);
              }}
            >
              {scope === 'important' ? tl('scopeImportant') : tl('scopeAll')}
            </button>
          ))}
        </div>
        <p className="meta">{tl('scopeHint')}</p>
      </div>
      <form
        className="form-grid admin-section admin-filters"
        onSubmit={apply}
        aria-label={tl('show')}
      >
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
        <table className="tf-table">
          <thead>
            <tr>
              <th scope="col">{tl('time')}</th>
              <th scope="col">{tl('who')}</th>
              <th scope="col">{tl('what')}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((entry) => {
              const told = story(entry);
              return (
                <tr
                  key={entry.id}
                  data-testid="audit-row"
                  data-action={entry.action}
                  data-important={String(told.important)}
                >
                  <td className="audit-time">{displayDateTime(entry.createdAt, timeZone)}</td>
                  <td>{whoWithRole(entry)}</td>
                  <th scope="row">
                    {/* The whole sentence opens the entry: a big target, read as it is. */}
                    <button
                      type="button"
                      className="audit-entry"
                      aria-haspopup="dialog"
                      data-testid="audit-open"
                      onClick={() => {
                        setOpen(entry);
                      }}
                    >
                      {told.sentence}
                    </button>
                  </th>
                </tr>
              );
            })}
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
        title={openStory === null ? '' : openStory.sentence}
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
        {open === null || openStory === null ? null : (
          <div className="tf-stack" data-testid="audit-detail">
            <p className="muted">
              {displayDateTime(open.createdAt, timeZone)} · {whoWithRole(open)}
            </p>
            {openStory.changes.length === 0 ? (
              <p>{tl('noChanges')}</p>
            ) : (
              <table className="tf-table audit-changes" data-testid="audit-changes">
                <caption className="tf-visually-hidden">{tl('change')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{tl('change')}</th>
                    <th scope="col">{tl('before')}</th>
                    <th scope="col" aria-hidden="true" />
                    <th scope="col">{tl('after')}</th>
                  </tr>
                </thead>
                <tbody>
                  {openStory.changes.map((change, index) => (
                    <tr key={index} data-testid="audit-change">
                      <th scope="row">{change.label}</th>
                      <td>{change.before}</td>
                      <td aria-hidden="true">→</td>
                      <td>{change.after}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </Dialog>
    </section>
  );
}
