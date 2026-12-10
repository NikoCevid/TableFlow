'use client';

import { Alert } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { DEFAULT_TIME_ZONE } from '../../i18n/locales.ts';
import { useResource } from '../../lib/admin/use-resource.ts';
import { api, call } from '../../lib/api.ts';
import { useFormat } from '../../lib/use-format.ts';
import { useAdmin } from '../admin/admin-context.tsx';
import { useAuditText } from '../admin/use-audit-text.ts';
import { useErrorText } from '../error-text.tsx';

/**
 * "Pregled" of the platform's workspace (A-188): what the venue has for being
 * set up, and the platform's last change. Counts only: no orders, guests or
 * analytics.
 */
export function WorkspaceOverview() {
  const { displayDateTime } = useFormat();
  const t = useTranslations();
  const to = useTranslations('platform.workspace.overview');
  const errorText = useErrorText();
  const { venueId, routes } = useAdmin();
  const { label } = useAuditText();
  const { state } = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}/setup', { params: { path: { venueId } } })),
    [venueId],
  );

  if (state.status === 'loading') return <p role="status">{t('common.loading')}</p>;
  if (state.status === 'error') {
    return (
      <Alert tone="danger" live="alert">
        {errorText(state.error)}
      </Alert>
    );
  }
  const setup = state.value;
  const last = setup.lastPlatformChange;

  return (
    <section aria-labelledby="ws-overview-title">
      <div className="admin-section__head">
        <h2 id="ws-overview-title" className="admin-title">
          {to('title')}
        </h2>
      </div>
      <p className="muted">{to('intro')}</p>

      {setup.menu.categories + setup.menu.products === 0 ||
      setup.staff.OWNER + setup.staff.pendingInvitations === 0 ? (
        // A wizard stopped half way goes on from here (A-190).
        <section
          className="ws-next tf-card"
          aria-labelledby="ws-next-title"
          data-testid="next-steps"
        >
          <h3 id="ws-next-title">{to('nextTitle')}</h3>
          <ul>
            {setup.staff.OWNER + setup.staff.pendingInvitations === 0 ? (
              <li>
                <Link href={routes.staff(venueId)}>{to('nextOwner')}</Link>
              </li>
            ) : null}
            {setup.menu.categories + setup.menu.products === 0 ? (
              <li>
                <Link href={routes.menu(venueId)}>{to('nextMenu')}</Link>
              </li>
            ) : null}
          </ul>
        </section>
      ) : null}

      <section
        className="ws-last"
        aria-labelledby="ws-last-title"
        data-testid="last-platform-change"
      >
        <h3 id="ws-last-title">{to('lastChange')}</h3>
        <p>
          {last === null
            ? to('lastChangeNone')
            : to('lastChangeText', {
                when: displayDateTime(last.at, DEFAULT_TIME_ZONE),
                who: last.actorName ?? to('unknownActor'),
                what: label(last.action),
              })}
        </p>
      </section>

      <div className="ws-cards">
        <section className="tf-card" aria-labelledby="ws-menu">
          <h3 id="ws-menu">{to('menu')}</h3>
          <ul>
            <li>{to('categories', { count: setup.menu.categories })}</li>
            <li>{to('products', { count: setup.menu.products })}</li>
            <li>{to('soldOut', { count: setup.menu.soldOut })}</li>
            {setup.menu.unpriced === 0 ? null : (
              <li>
                {to('unpriced', { count: setup.menu.unpriced })} ·{' '}
                <Link href={`${routes.menu(venueId)}?filter=unpriced`}>{to('unpricedLink')}</Link>
              </li>
            )}
            {setup.menu.withoutEnglish === 0 ? null : (
              <li data-testid="without-english">
                {to('untranslated', { count: setup.menu.withoutEnglish })} ·{' '}
                <Link href={`${routes.menu(venueId)}?filter=untranslated`}>
                  {to('untranslatedLink')}
                </Link>
              </li>
            )}
            <li>{to('modifierGroups', { count: setup.menu.modifierGroups })}</li>
          </ul>
        </section>
        <section className="tf-card" aria-labelledby="ws-tables">
          <h3 id="ws-tables">{to('tables')}</h3>
          <ul>
            <li>{to('tablesTotal', { count: setup.tables.total })}</li>
            <li>{to('withCode', { count: setup.tables.withCode })}</li>
          </ul>
        </section>
        <section className="tf-card" aria-labelledby="ws-plans">
          <h3 id="ws-plans">{to('floorPlans')}</h3>
          <ul>
            <li>{to('plansTotal', { count: setup.floorPlans.total })}</li>
            <li>{to('published', { count: setup.floorPlans.published })}</li>
            <li>{to('drafts', { count: setup.floorPlans.drafts })}</li>
          </ul>
        </section>
        <section className="tf-card" aria-labelledby="ws-staff">
          <h3 id="ws-staff">{to('staff')}</h3>
          <ul>
            {(['OWNER', 'WAITER'] as const).map((role) => (
              <li key={role}>{to(`role.${role}`, { count: setup.staff[role] })}</li>
            ))}
            <li>{to('pending', { count: setup.staff.pendingInvitations })}</li>
          </ul>
        </section>
      </div>
    </section>
  );
}
