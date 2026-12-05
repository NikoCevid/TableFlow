'use client';

import { Alert, Badge, Button, TextField } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useErrorText } from '../../../components/error-text.tsx';
import { PlatformFrame } from '../../../components/platform/platform-frame.tsx';
import { useResource } from '../../../lib/admin/use-resource.ts';
import { api, call } from '../../../lib/api.ts';
import { displayDateTime } from '../../../lib/format.ts';
import { formText } from '../../../lib/form.ts';
import { ROUTES } from '../../../lib/navigation.ts';
import { useStaffSession } from '../../../lib/use-staff-session.ts';
import { DEFAULT_TIME_ZONE } from '../../../i18n/locales.ts';

/** Venues per page of the list. */
const PAGE = 25;

/**
 * The platform's console (A-188): every venue, searched by name, with what
 * setting it up needs to see; open one to work on it. A new venue is opened
 * here too. Nothing about any venue's orders, guests or reports.
 */
export default function PlatformPage() {
  const t = useTranslations();
  const errorText = useErrorText();
  const session = useStaffSession();

  if (session.status !== 'ready') {
    return (
      <main id="content" className="shell-main">
        {session.status === 'error' ? (
          <Alert tone="danger" live="alert">
            {errorText(session.error)}
          </Alert>
        ) : (
          <p role="status">{t('common.loading')}</p>
        )}
      </main>
    );
  }
  if (!session.me.user.isPlatformAdmin) {
    return (
      <main id="content" className="shell-main tf-stack">
        <Alert tone="warning">{t('platform.noAccess')}</Alert>
        <p>
          <Link href={ROUTES.venues}>{t('nav.venues')}</Link>
        </p>
      </main>
    );
  }
  return <PlatformAdmin />;
}

function PlatformAdmin() {
  const t = useTranslations();
  const tp = useTranslations('platform');
  const errorText = useErrorText();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  // One more than a page: whether there is a next one.
  const { state } = useResource(
    () =>
      call(
        api().GET('/api/v1/platform/venues', {
          params: {
            query: { limit: PAGE + 1, offset: page * PAGE, ...(query === '' ? {} : { q: query }) },
          },
        }),
      ),
    [query, page],
  );
  const venues = state.status === 'ready' ? state.value.slice(0, PAGE) : [];
  const hasNext = state.status === 'ready' && state.value.length > PAGE;
  return (
    <PlatformFrame
      title={tp('console')}
      actions={
        <>
          <Link className="tf-button tf-button--ghost" href={ROUTES.platformCatalog}>
            {tp('catalogLink')}
          </Link>
          <Link className="tf-button tf-button--ghost" href={ROUTES.platform}>
            {t('nav.venues')}
          </Link>
          <Link className="tf-button tf-button--ghost" href={ROUTES.account}>
            {t('nav.account')}
          </Link>
        </>
      }
    >
      <section className="admin-section" aria-labelledby="platform-venues">
        <div className="admin-section__head">
          <h2 id="platform-venues" className="admin-title">
            {tp('venues')}
          </h2>
          <Link className="tf-button tf-button--primary" href={ROUTES.platformNew}>
            {tp('wizard.add')}
          </Link>
        </div>
        <form
          className="platform-search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            setQuery(formText(new FormData(event.currentTarget), 'q').trim());
            setPage(0);
          }}
        >
          <TextField label={tp('search')} name="q" type="search" defaultValue={query} />
          <Button type="submit" variant="secondary">
            {tp('searchButton')}
          </Button>
        </form>
        {state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
        {state.status === 'error' ? (
          <Alert tone="danger" live="alert">
            {errorText(state.error)}
          </Alert>
        ) : null}
        {state.status === 'ready' && venues.length === 0 ? (
          <p>{query === '' ? tp('empty') : tp('noneFound')}</p>
        ) : null}
        {venues.length > 0 ? (
          <table className="tf-table">
            <thead>
              <tr>
                <th scope="col">{tp('name')}</th>
                <th scope="col">{tp('cityColumn')}</th>
                <th scope="col">{tp('status')}</th>
                <th scope="col">{tp('tables')}</th>
                <th scope="col">{tp('plan')}</th>
                <th scope="col">{tp('addedAt')}</th>
                <th scope="col">{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {venues.map((venue) => (
                <tr key={venue.id} data-testid="platform-venue">
                  <th scope="row">
                    {venue.name}
                    {venue.legalName === null ? null : (
                      <span className="muted"> · {venue.legalName}</span>
                    )}
                  </th>
                  <td>{venue.city ?? t('common.none')}</td>
                  <td>
                    <Badge tone={venue.status === 'ACTIVE' ? 'accent' : 'warning'}>
                      {t(`platform.statusName.${venue.status}`)}
                    </Badge>
                  </td>
                  <td>{venue.tableCount}</td>
                  <td>{venue.hasPublishedPlan ? tp('planPublished') : tp('planNone')}</td>
                  <td>{displayDateTime(venue.createdAt, DEFAULT_TIME_ZONE)}</td>
                  <td>
                    <Link
                      className="tf-button tf-button--primary"
                      href={ROUTES.platformVenue(venue.id)}
                      aria-label={tp('openLabel', { name: venue.name })}
                    >
                      {tp('open')}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {page === 0 && !hasNext ? null : (
          <nav className="platform-pages" aria-label={tp('pages')}>
            <Button
              variant="secondary"
              disabled={page === 0}
              onClick={() => {
                setPage((n) => Math.max(0, n - 1));
              }}
            >
              {tp('previous')}
            </Button>
            <span>{tp('page', { page: page + 1 })}</span>
            <Button
              variant="secondary"
              disabled={!hasNext}
              onClick={() => {
                setPage((n) => n + 1);
              }}
            >
              {tp('next')}
            </Button>
          </nav>
        )}
      </section>
    </PlatformFrame>
  );
}
