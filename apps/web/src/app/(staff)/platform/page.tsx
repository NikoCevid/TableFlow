'use client';

import { Alert, Badge, Button, TextField } from '@tableflow/ui';
import { createVenueSchema } from '@tableflow/validation';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { useFieldError } from '../../../components/admin/use-field-error.ts';
import { useErrorText } from '../../../components/error-text.tsx';
import { type FieldErrors, apiFieldErrors, check, textOrNull } from '../../../lib/admin/form.ts';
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
  const { state, reload } = useResource(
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
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [created, setCreated] = useState<string | null>(null);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const optional = (name: string) => {
      const value = textOrNull(formText(form, name));
      return value === null ? {} : { [name]: value };
    };
    const checked = check(createVenueSchema, {
      name: formText(form, 'name').trim(),
      ownerEmail: formText(form, 'ownerEmail').trim(),
      ...optional('city'),
      ...optional('legalName'),
      ...optional('oib'),
    });
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    setError(null);
    setCreated(null);
    setBusy(true);
    try {
      const venue = await call(api().POST('/api/v1/platform/venues', { body: checked.data }));
      formElement.reset();
      setCreated(tp('created', { name: venue.name, email: venue.ownerInvitation.email }));
      reload();
    } catch (failure) {
      setErrors(apiFieldErrors(failure) ?? {});
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="admin">
      <header className="shell-header">
        <h1>{tp('console')}</h1>
        <Link className="tf-button tf-button--ghost" href={ROUTES.venues}>
          {t('nav.venues')}
        </Link>
        <Link className="tf-button tf-button--ghost" href={ROUTES.account}>
          {t('nav.account')}
        </Link>
      </header>
      <main id="content" className="admin__main">
        <section className="admin-section" aria-labelledby="platform-venues">
          <h2 id="platform-venues">{tp('venues')}</h2>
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
            <table className="data-table">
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
        <section className="admin-section" aria-labelledby="platform-create">
          <h2 id="platform-create">{tp('create')}</h2>
          {created === null ? null : (
            <Alert tone="success" live="status" className="board-notice">
              {created}
            </Alert>
          )}
          {error === null ? null : (
            <Alert tone="danger" live="alert" className="board-notice">
              {errorText(error)}
            </Alert>
          )}
          <form className="tf-stack" onSubmit={(e) => void submit(e)} noValidate>
            <div className="form-grid">
              <TextField label={tp('name')} name="name" required error={fieldError('name')} />
              <TextField
                label={tp('ownerEmail')}
                name="ownerEmail"
                type="email"
                inputMode="email"
                required
                error={fieldError('ownerEmail')}
              />
              <TextField label={tp('city')} name="city" error={fieldError('city')} />
              <TextField label={tp('legalName')} name="legalName" error={fieldError('legalName')} />
              <TextField
                label={tp('oib')}
                name="oib"
                inputMode="numeric"
                maxLength={11}
                error={fieldError('oib')}
              />
            </div>
            <div>
              <Button type="submit" busy={busy}>
                {tp('create')}
              </Button>
            </div>
          </form>
        </section>
      </main>
    </div>
  );
}
