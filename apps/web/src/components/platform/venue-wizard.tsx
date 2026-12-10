'use client';

import { uuidv7 } from '@tableflow/shared';
import { Alert, Button, TextField } from '@tableflow/ui';
import { createVenueSchema } from '@tableflow/validation';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { DEFAULT_TIME_ZONE } from '../../i18n/locales.ts';
import { type FieldErrors, apiFieldErrors, check, textOrNull } from '../../lib/admin/form.ts';
import { api, call } from '../../lib/api.ts';
import { useFormat } from '../../lib/use-format.ts';
import { formText } from '../../lib/form.ts';
import { ROUTES } from '../../lib/navigation.ts';
import { type ShownSetupLink, SetupLinkDialog } from '../admin/setup-link-dialog.tsx';
import { useFieldError } from '../admin/use-field-error.ts';
import { useErrorText } from '../error-text.tsx';
import { MenuCopyForm, type MenuCopyResult } from './menu-copy-form.tsx';

type Step = 'venue' | 'owner' | 'menu' | 'done';
const STEPS: readonly Step[] = ['venue', 'owner', 'menu', 'done'];

interface VenueData {
  readonly name: string;
  readonly city?: string;
  readonly address?: string;
  readonly legalName?: string;
  readonly oib?: string;
}

const venueFields = createVenueSchema.pick({
  name: true,
  city: true,
  address: true,
  legalName: true,
  oib: true,
});

/**
 * "Dodaj kafić" (A-190): the venue's data, its first owner (an invitation of
 * 7 days (A-212) whose link and QR code show once), its menu (empty, or copied from
 * another venue), done. The venue's id is chosen here once, so sending it
 * again (a lost answer, a second click, going back) makes no second venue and
 * no second invitation. Stopped half way, the venue is on the list and its
 * workspace finishes the rest.
 */
export function VenueWizard() {
  const { displayDateTime } = useFormat();
  const tw = useTranslations('platform.wizard');
  const [venueId] = useState(() => uuidv7());
  const [step, setStep] = useState<Step>('venue');
  const [venue, setVenue] = useState<VenueData | null>(null);
  const [owner, setOwner] = useState<{ email: string; expiresAt: string } | null>(null);
  const [shown, setShown] = useState<ShownSetupLink | null>(null);
  const [menu, setMenu] = useState<MenuCopyResult | 'already' | 'empty' | null>(null);

  return (
    <div className="wizard tf-stack">
      <ol className="wizard-steps" aria-label={tw('steps')}>
        {STEPS.map((candidate, index) => (
          <li
            key={candidate}
            aria-current={candidate === step ? 'step' : undefined}
            className={STEPS.indexOf(step) > index ? 'wizard-steps__done' : undefined}
          >
            <span className="wizard-steps__number" aria-hidden="true">
              {index + 1}
            </span>
            {tw(`step.${candidate}`)}
          </li>
        ))}
      </ol>

      {step === 'venue' ? (
        <VenueStep
          initial={venue}
          onNext={(data) => {
            setVenue(data);
            setStep('owner');
          }}
        />
      ) : null}
      {step === 'owner' && venue !== null ? (
        <OwnerStep
          venueId={venueId}
          venue={venue}
          created={owner}
          onBack={() => {
            setStep('venue');
          }}
          onCreated={(invited, link) => {
            setOwner(invited);
            setShown(link);
          }}
          onNext={() => {
            setStep('menu');
          }}
        />
      ) : null}
      {step === 'menu' ? (
        <section className="tf-card tf-stack" aria-labelledby="wizard-menu">
          <h2 id="wizard-menu" className="admin-title">
            {tw('step.menu')}
          </h2>
          <p className="muted">{tw('menuIntro')}</p>
          <MenuCopyForm
            venueId={venueId}
            allowEmpty
            submitLabel={tw('next')}
            onEmpty={() => {
              setMenu('empty');
              setStep('done');
            }}
            onCopied={(result) => {
              setMenu(result);
              setStep('done');
            }}
          />
        </section>
      ) : null}
      {step === 'done' && venue !== null ? (
        <section
          className="tf-card tf-stack"
          aria-labelledby="wizard-done"
          data-testid="wizard-done"
        >
          <h2 id="wizard-done" className="admin-title">
            {tw('doneTitle', { name: venue.name })}
          </h2>
          <ul>
            <li>
              {owner === null
                ? tw('doneNoOwner')
                : tw('doneOwner', {
                    email: owner.email,
                    time: displayDateTime(owner.expiresAt, DEFAULT_TIME_ZONE),
                  })}
            </li>
            <li>
              {menu === null || menu === 'empty'
                ? tw('doneMenuEmpty')
                : menu === 'already'
                  ? tw('doneMenuAlready')
                  : tw(menu.withPrices ? 'doneMenuCopied' : 'doneMenuCopiedNoPrices', {
                      categories: menu.categories,
                      products: menu.products,
                      images: menu.images,
                    })}
            </li>
          </ul>
          <div>
            <Link className="tf-button tf-button--primary" href={ROUTES.platformVenue(venueId)}>
              {tw('openWorkspace')}
            </Link>
          </div>
        </section>
      ) : null}

      <SetupLinkDialog
        link={shown}
        onClose={() => {
          setShown(null);
        }}
      />
    </div>
  );
}

function VenueStep({
  initial,
  onNext,
}: {
  readonly initial: VenueData | null;
  readonly onNext: (data: VenueData) => void;
}) {
  const tw = useTranslations('platform.wizard');
  const tp = useTranslations('platform');
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const optional = (name: string) => {
      const value = textOrNull(formText(form, name));
      return value === null ? {} : { [name]: value };
    };
    const checked = check(venueFields, {
      name: formText(form, 'name').trim(),
      ...optional('city'),
      ...optional('address'),
      ...optional('legalName'),
      ...optional('oib'),
    });
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    onNext(checked.data);
  };

  return (
    <section className="tf-card tf-stack" aria-labelledby="wizard-venue">
      <h2 id="wizard-venue" className="admin-title">
        {tw('step.venue')}
      </h2>
      <form className="tf-stack" onSubmit={submit} noValidate>
        <div className="form-grid">
          <TextField
            label={tp('name')}
            name="name"
            required
            defaultValue={initial?.name}
            error={fieldError('name')}
          />
          <TextField
            label={tp('city')}
            name="city"
            defaultValue={initial?.city}
            error={fieldError('city')}
          />
          <TextField
            label={tw('address')}
            name="address"
            defaultValue={initial?.address}
            error={fieldError('address')}
          />
          <TextField
            label={tp('legalName')}
            name="legalName"
            defaultValue={initial?.legalName}
            error={fieldError('legalName')}
          />
          <TextField
            label={tp('oib')}
            name="oib"
            inputMode="numeric"
            maxLength={11}
            defaultValue={initial?.oib}
            error={fieldError('oib')}
          />
        </div>
        <div>
          <Button type="submit">{tw('next')}</Button>
        </div>
      </form>
    </section>
  );
}

function OwnerStep({
  venueId,
  venue,
  created,
  onBack,
  onCreated,
  onNext,
}: {
  readonly venueId: string;
  readonly venue: VenueData;
  readonly created: { email: string; expiresAt: string } | null;
  readonly onBack: () => void;
  readonly onCreated: (owner: { email: string; expiresAt: string }, link: ShownSetupLink) => void;
  readonly onNext: () => void;
}) {
  const { displayDateTime } = useFormat();
  const tw = useTranslations('platform.wizard');
  const tp = useTranslations('platform');
  const ts = useTranslations('admin.staff');
  const errorText = useErrorText();
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const checked = check(createVenueSchema, {
      ...venue,
      id: venueId,
      ownerEmail: formText(form, 'ownerEmail').trim(),
      sendEmail: form.get('sendEmail') === 'on',
    });
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    setFailure(null);
    setBusy(true);
    try {
      const opened = await call(api().POST('/api/v1/platform/venues', { body: checked.data }));
      onCreated(
        { email: opened.ownerInvitation.email, expiresAt: opened.ownerInvitation.expiresAt },
        { who: opened.ownerInvitation.email, kind: 'invitation', ...opened.setupLink },
      );
    } catch (error) {
      setErrors(apiFieldErrors(error) ?? {});
      setFailure(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="tf-card tf-stack" aria-labelledby="wizard-owner">
      <h2 id="wizard-owner" className="admin-title">
        {tw('step.owner')}
      </h2>
      <p className="muted">{tw('ownerIntro', { name: venue.name })}</p>
      {created === null ? null : (
        <Alert tone="success" live="status">
          {tw('ownerCreated', {
            email: created.email,
            time: displayDateTime(created.expiresAt, DEFAULT_TIME_ZONE),
          })}
        </Alert>
      )}
      <form className="tf-stack" onSubmit={(event) => void submit(event)} noValidate>
        <TextField
          label={tp('ownerEmail')}
          name="ownerEmail"
          type="email"
          inputMode="email"
          autoComplete="off"
          required
          defaultValue={created?.email}
          error={fieldError('ownerEmail')}
        />
        <label className="tf-check">
          <input type="checkbox" name="sendEmail" />
          <span>{ts('sendEmail')}</span>
        </label>
        {failure === null ? null : (
          <Alert tone="danger" live="alert">
            {errorText(failure)}
          </Alert>
        )}
        <div className="row-actions">
          <Button variant="secondary" onClick={onBack}>
            {tw('back')}
          </Button>
          <Button type="submit" busy={busy} variant={created === null ? 'primary' : 'secondary'}>
            {created === null ? tw('create') : tw('newLink')}
          </Button>
          {created === null ? null : <Button onClick={onNext}>{tw('next')}</Button>}
        </div>
      </form>
    </section>
  );
}
