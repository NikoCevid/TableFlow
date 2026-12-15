'use client';

import { updateVenueSchema, VENUE_LIMITS } from '@tableflow/validation';
import { Alert, Button, TextField } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { BasePriceDateForm } from '../../../../../../components/admin/base-price-date-form.tsx';
import { useAdmin } from '../../../../../../components/admin/admin-context.tsx';
import { useFieldError } from '../../../../../../components/admin/use-field-error.ts';
import { useErrorText } from '../../../../../../components/error-text.tsx';
import { type Venue, api, call, ifMatch } from '../../../../../../lib/api.ts';
import {
  type FieldErrors,
  apiFieldErrors,
  check,
  decimalOrNull,
  integerOrNull,
  textOrNull,
} from '../../../../../../lib/admin/form.ts';
import { can } from '../../../../../../lib/admin/permissions.ts';
import { useResource } from '../../../../../../lib/admin/use-resource.ts';
import { formText } from '../../../../../../lib/form.ts';
import { ApiError } from '@tableflow/api-client';

export default function SettingsPage() {
  const t = useTranslations();
  const errorText = useErrorText();
  const { venueId, access } = useAdmin();
  const { state, reloaded } = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}', { params: { path: { venueId } } })),
    [venueId],
  );
  // Kept here, not in the form: the form remounts with every new version.
  const [result, setResult] = useState<Result | null>(null);
  return (
    <section className="tf-stack">
      <h2 className="admin-title">{t('admin.settings.title')}</h2>
      {result === null ? null : (
        <Alert tone={result.ok ? 'success' : 'danger'} live={result.ok ? 'status' : 'alert'}>
          {result.text}
        </Alert>
      )}
      {state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {state.status === 'ready' && can(access, 'menu.base_price') ? (
        <BasePriceDateForm venue={state.value} reloaded={reloaded} />
      ) : null}
      {state.status === 'ready' ? (
        <SettingsForm
          key={state.value.version}
          venue={state.value}
          reloaded={reloaded}
          onResult={setResult}
        />
      ) : null}
    </section>
  );
}

/** Minutes since midnight <-> "HH:MM". */
const toClock = (minutes: number) =>
  `${String(Math.trunc(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const fromClock = (value: string): number => {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  return match === null ? Number.NaN : Number(match[1]) * 60 + Number(match[2]);
};

interface Result {
  readonly ok: boolean;
  readonly text: string;
}

function SettingsForm({
  venue,
  reloaded,
  onResult: setResult,
}: {
  readonly venue: Venue;
  readonly reloaded: () => Promise<void>;
  readonly onResult: (result: Result | null) => void;
}) {
  const t = useTranslations();
  const ts = useTranslations('admin.settings');
  const errorText = useErrorText();
  const { access, venueId } = useAdmin();
  const legal = can(access, 'venue.update_legal');
  // A-213: only the platform changes the settings; the owner sees them.
  const editable = can(access, 'venue.update');
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);
  const [busy, setBusy] = useState(false);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value: Record<string, unknown> = {
      name: formText(form, 'name').trim(),
      address: textOrNull(formText(form, 'address')),
      city: textOrNull(formText(form, 'city')),
      postalCode: textOrNull(formText(form, 'postalCode')),
      contactEmail: textOrNull(formText(form, 'contactEmail')),
      contactPhone: textOrNull(formText(form, 'contactPhone')),
      acceptanceMode: formText(form, 'acceptanceMode'),
      unacknowledgedAlertSeconds: integerOrNull(formText(form, 'unacknowledgedAlertSeconds')),
      guestSessionTtlMinutes: integerOrNull(formText(form, 'guestSessionTtlMinutes')),
      guestSessionIdleMinutes: integerOrNull(formText(form, 'guestSessionIdleMinutes')),
      businessDayCutoffMinutes: fromClock(formText(form, 'businessDayCutoffMinutes')),
      locationCheck: form.get('locationCheck') === 'on',
      latitude: decimalOrNull(formText(form, 'latitude')),
      longitude: decimalOrNull(formText(form, 'longitude')),
      locationRadiusM: integerOrNull(formText(form, 'locationRadiusM')),
    };
    if (legal) {
      value.legalName = textOrNull(formText(form, 'legalName'));
      value.oib = textOrNull(formText(form, 'oib'));
    }
    // Only what changed: an unchanged field is not an edit (and not an audit entry).
    const current = venue as unknown as Record<string, unknown>;
    const changes = Object.fromEntries(
      Object.entries(value).filter(([key, entry]) => entry !== current[key]),
    );
    const checked = check(updateVenueSchema, changes);
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    setResult(null);
    try {
      await call(
        api().PATCH('/api/v1/venues/{venueId}', {
          params: { path: { venueId }, header: { 'If-Match': ifMatch(venue.version) } },
          body: checked.data,
        }),
      );
      // Said once the form shows the saved state (it remounts with the new version).
      await reloaded();
      setResult({ ok: true, text: t('common.saved') });
    } catch (error) {
      const fields = apiFieldErrors(error);
      if (fields !== null) setErrors(fields);
      setResult({
        ok: false,
        text:
          error instanceof ApiError && error.code === 'VERSION_CONFLICT'
            ? t('common.conflict')
            : errorText(error),
      });
      if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') await reloaded();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="tf-stack" onSubmit={(e) => void submit(e)} noValidate>
      {editable ? null : (
        <Alert tone="info" className="settings-read-only">
          {ts('readOnly')}
        </Alert>
      )}
      <fieldset className="settings-fields tf-stack" disabled={!editable}>
        <fieldset className="choice-group tf-stack admin-fieldset">
          <legend>{ts('general')}</legend>
          <div className="form-grid">
            <TextField
              label={ts('name')}
              name="name"
              defaultValue={venue.name}
              required
              error={fieldError('name')}
            />
            <TextField
              label={ts('address')}
              name="address"
              defaultValue={venue.address ?? ''}
              error={fieldError('address')}
            />
            <TextField
              label={ts('city')}
              name="city"
              defaultValue={venue.city ?? ''}
              error={fieldError('city')}
            />
            <TextField
              label={ts('postalCode')}
              name="postalCode"
              defaultValue={venue.postalCode ?? ''}
              error={fieldError('postalCode')}
            />
            <TextField
              label={ts('contactEmail')}
              name="contactEmail"
              type="email"
              defaultValue={venue.contactEmail ?? ''}
              error={fieldError('contactEmail')}
            />
            <TextField
              label={ts('contactPhone')}
              name="contactPhone"
              type="tel"
              defaultValue={venue.contactPhone ?? ''}
              error={fieldError('contactPhone')}
            />
          </div>
        </fieldset>
        <fieldset className="choice-group tf-stack admin-fieldset">
          <legend>{ts('ordering')}</legend>
          <fieldset className="choice-group">
            <legend>{ts('acceptanceMode')}</legend>
            <label className="choice">
              <input
                type="radio"
                name="acceptanceMode"
                value="MANUAL"
                defaultChecked={venue.acceptanceMode === 'MANUAL'}
              />
              {ts('manual')}
            </label>
            <label className="choice">
              <input
                type="radio"
                name="acceptanceMode"
                value="AUTO"
                defaultChecked={venue.acceptanceMode === 'AUTO'}
              />
              {ts('auto')}
            </label>
          </fieldset>
          <div className="form-grid">
            <TextField
              label={ts('alert')}
              name="unacknowledgedAlertSeconds"
              inputMode="numeric"
              defaultValue={String(venue.unacknowledgedAlertSeconds)}
              hint={`${String(VENUE_LIMITS.unacknowledgedAlertSeconds.min)}–${String(VENUE_LIMITS.unacknowledgedAlertSeconds.max)}`}
              error={fieldError('unacknowledgedAlertSeconds')}
            />
            <TextField
              label={ts('ttl')}
              name="guestSessionTtlMinutes"
              inputMode="numeric"
              defaultValue={String(venue.guestSessionTtlMinutes)}
              hint={`${String(VENUE_LIMITS.guestSessionTtlMinutes.min)}–${String(VENUE_LIMITS.guestSessionTtlMinutes.max)}`}
              error={fieldError('guestSessionTtlMinutes')}
            />
            <TextField
              label={ts('idle')}
              name="guestSessionIdleMinutes"
              inputMode="numeric"
              defaultValue={String(venue.guestSessionIdleMinutes)}
              hint={`${ts('idleHint')} ${String(VENUE_LIMITS.guestSessionIdleMinutes.min)}–${String(VENUE_LIMITS.guestSessionIdleMinutes.max)}`}
              error={fieldError('guestSessionIdleMinutes')}
            />
            <TextField
              label={ts('cutoff')}
              name="businessDayCutoffMinutes"
              type="time"
              defaultValue={toClock(venue.businessDayCutoffMinutes)}
              hint={ts('cutoffHint')}
              error={fieldError('businessDayCutoffMinutes')}
            />
          </div>
        </fieldset>
        <fieldset className="choice-group tf-stack admin-fieldset" data-testid="settings-location">
          <legend>{ts('location')}</legend>
          <p className="muted">{ts('locationHint')}</p>
          <label className="tf-check">
            <input
              type="checkbox"
              name="locationCheck"
              defaultChecked={venue.locationCheck}
              aria-describedby={
                fieldError('locationCheck') === undefined ? undefined : 'location-check-error'
              }
            />
            <span>{ts('locationCheck')}</span>
          </label>
          {fieldError('locationCheck') === undefined ? null : (
            <p className="tf-field__error" id="location-check-error">
              {fieldError('locationCheck')}
            </p>
          )}
          <div className="form-grid">
            <TextField
              label={ts('latitude')}
              name="latitude"
              inputMode="decimal"
              defaultValue={venue.latitude === null ? '' : String(venue.latitude)}
              hint={ts('latitudeHint')}
              error={fieldError('latitude')}
            />
            <TextField
              label={ts('longitude')}
              name="longitude"
              inputMode="decimal"
              defaultValue={venue.longitude === null ? '' : String(venue.longitude)}
              hint={ts('longitudeHint')}
              error={fieldError('longitude')}
            />
            <TextField
              label={ts('radius')}
              name="locationRadiusM"
              inputMode="numeric"
              defaultValue={String(venue.locationRadiusM)}
              hint={`${String(VENUE_LIMITS.locationRadiusM.min)}–${String(VENUE_LIMITS.locationRadiusM.max)} m`}
              error={fieldError('locationRadiusM')}
            />
          </div>
        </fieldset>
        <fieldset className="choice-group tf-stack admin-fieldset">
          <legend>{ts('legal')}</legend>
          <p className="muted">{legal ? ts('legalHint') : ts('legalReadOnly')}</p>
          <div className="form-grid">
            <TextField
              label={ts('legalName')}
              name="legalName"
              defaultValue={venue.legalName ?? ''}
              readOnly={!legal}
              error={fieldError('legalName')}
            />
            <TextField
              label={ts('oib')}
              name="oib"
              inputMode="numeric"
              maxLength={11}
              defaultValue={venue.oib ?? ''}
              readOnly={!legal}
              error={fieldError('oib')}
            />
          </div>
        </fieldset>
      </fieldset>
      {fieldError('') === undefined ? null : (
        <Alert tone="warning" live="alert">
          {fieldError('')}
        </Alert>
      )}
      {editable ? (
        <div>
          <Button type="submit" busy={busy}>
            {t('common.save')}
          </Button>
        </div>
      ) : null}
    </form>
  );
}
