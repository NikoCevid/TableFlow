'use client';

import { ApiError } from '@tableflow/api-client';
import {
  FEATURE_STATUS,
  VENUE_FEATURES,
  VENUE_TYPES,
  type VenueFeature,
  type VenueType,
} from '@tableflow/shared';
import { Alert, Badge, Button, Switch } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { type Venue, api, call, ifMatch } from '../../lib/api.ts';
import { useErrorText } from '../error-text.tsx';

interface Result {
  readonly ok: boolean;
  readonly text: string;
}

/**
 * The venue's type and features (A-205), in the platform's "Postavke" only:
 * no role of a venue may change them. Each feature switches on its own
 * (audited as PLATFORM); a planned one says "Uskoro" and does nothing yet.
 */
export function VenueProfileSection({
  venue,
  reloaded,
}: {
  readonly venue: Venue;
  readonly reloaded: () => Promise<void>;
}) {
  const tv = useTranslations('platform.venueType');
  const t = useTranslations();
  const errorText = useErrorText();
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [type, setType] = useState<VenueType>(venue.venueType);
  const [applyProfile, setApplyProfile] = useState(false);
  const enabled = new Set<VenueFeature>(venue.features);

  const conflictText = (error: unknown): string => {
    if (!(error instanceof ApiError)) return errorText(error);
    if (error.code === 'VERSION_CONFLICT') return t('common.conflict');
    const details = error.details as {
      reason?: unknown;
      requires?: unknown;
      required_by?: unknown;
    };
    const names = (list: unknown) =>
      (Array.isArray(list) ? (list as VenueFeature[]) : [])
        .map((feature) => tv(`features.${feature}.name`))
        .join(', ');
    if (details.reason === 'feature_requires') {
      return tv('conflict.feature_requires', { features: names(details.requires) });
    }
    if (details.reason === 'feature_required_by') {
      return tv('conflict.feature_required_by', { features: names(details.required_by) });
    }
    if (details.reason === 'open_orders') return tv('conflict.open_orders');
    if (details.reason === 'feature_planned') return tv('conflict.feature_planned');
    return errorText(error);
  };

  async function run(key: string, action: () => Promise<unknown>) {
    setBusy(key);
    setResult(null);
    try {
      await action();
      await reloaded();
      setResult({ ok: true, text: t('common.saved') });
    } catch (error) {
      setResult({ ok: false, text: conflictText(error) });
      if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') await reloaded();
    } finally {
      setBusy(null);
    }
  }

  const toggle = (feature: VenueFeature, on: boolean) =>
    run(feature, () =>
      call(
        api().PUT('/api/v1/venues/{venueId}/features/{feature}', {
          params: {
            path: { venueId: venue.id, feature },
            header: { 'If-Match': ifMatch(venue.version) },
          },
          body: { enabled: on },
        }),
      ),
    );

  const changeType = () =>
    run('type', () =>
      call(
        api().PUT('/api/v1/venues/{venueId}/type', {
          params: { path: { venueId: venue.id }, header: { 'If-Match': ifMatch(venue.version) } },
          body: { venueType: type, applyProfile },
        }),
      ),
    );

  return (
    <section
      className="tf-card tf-stack"
      aria-labelledby="venue-type-title"
      data-testid="venue-type"
    >
      <h3 id="venue-type-title" className="admin-title">
        {tv('title')}
      </h3>
      <p className="muted">{tv('intro')}</p>
      {result === null ? null : (
        <Alert tone={result.ok ? 'success' : 'danger'} live={result.ok ? 'status' : 'alert'}>
          {result.text}
        </Alert>
      )}

      <fieldset className="choice-group tf-stack admin-fieldset">
        <legend>{tv('type')}</legend>
        <p data-testid="venue-type-current">
          {tv('current', { name: tv(`types.${venue.venueType}.name`) })}
        </p>
        <div className="choice-group__options">
          {VENUE_TYPES.map((candidate) => (
            <label key={candidate} className="choice venue-type-choice">
              <input
                type="radio"
                name="venueType"
                value={candidate}
                checked={type === candidate}
                onChange={() => {
                  setType(candidate);
                }}
              />
              <span className="venue-type-choice__text">
                <strong>{tv(`types.${candidate}.name`)}</strong>
                <span className="muted">{tv(`types.${candidate}.description`)}</span>
              </span>
            </label>
          ))}
        </div>
        <label className="tf-check">
          <input
            type="checkbox"
            checked={applyProfile}
            onChange={(event) => {
              setApplyProfile(event.currentTarget.checked);
            }}
          />
          {tv('applyProfile')}
        </label>
        <p className="muted">{tv('applyProfileHint')}</p>
        <div>
          <Button
            type="button"
            variant="secondary"
            busy={busy === 'type'}
            disabled={busy !== null || (type === venue.venueType && !applyProfile)}
            onClick={() => void changeType()}
          >
            {tv('changeType')}
          </Button>
        </div>
      </fieldset>

      <fieldset className="choice-group tf-stack admin-fieldset">
        <legend>{tv('featuresTitle')}</legend>
        <ul className="tf-stack venue-features" data-testid="venue-features">
          {VENUE_FEATURES.map((feature) => (
            <li key={feature} className="venue-feature" data-feature={feature}>
              <div className="venue-feature__text">
                <strong>{tv(`features.${feature}.name`)}</strong>{' '}
                {FEATURE_STATUS[feature] === 'planned' ? (
                  <Badge tone="info">{tv('soon')}</Badge>
                ) : null}
                <p className="muted">{tv(`features.${feature}.description`)}</p>
              </div>
              {FEATURE_STATUS[feature] === 'planned' && !enabled.has(feature) ? (
                // A-205 phase 2: a planned feature is never turned on; one
                // still on from phase 1 can be turned off.
                <span className="muted" data-testid="feature-planned-off">
                  {tv('off')}
                </span>
              ) : (
                <Switch
                  label={tv(`features.${feature}.name`)}
                  checked={enabled.has(feature)}
                  onText={tv('on')}
                  offText={tv('off')}
                  busy={busy === feature}
                  onChange={(on) => void toggle(feature, on)}
                />
              )}
            </li>
          ))}
        </ul>
        <p className="muted">{tv('soonHint')}</p>
      </fieldset>
    </section>
  );
}
