'use client';

import { Alert, Button, TextField } from '@tableflow/ui';
import { venueBasePriceDateSchema } from '@tableflow/validation';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { ofAnotherDay } from '../../lib/admin/base-price.ts';
import { check } from '../../lib/admin/form.ts';
import { type ProductView, type Venue, api, call, ifMatch } from '../../lib/api.ts';
import { formText } from '../../lib/form.ts';
import { useFormat } from '../../lib/use-format.ts';
import { useErrorText } from '../error-text.tsx';
import { useAdmin } from './admin-context.tsx';
import { useFieldError } from './use-field-error.ts';
import { useSubmit } from './use-submit.ts';

/**
 * "Referentni datum bazne cijene" (A-225): the one setting the owner changes
 * too, so a form of its own. The base prices already entered keep their dates;
 * after a change, the products of another day are listed, to be checked by hand.
 */
export function BasePriceDateForm({
  venue,
  reloaded,
}: {
  readonly venue: Venue;
  readonly reloaded: () => Promise<void>;
}) {
  const t = useTranslations('admin.basePrice');
  const tc = useTranslations('common');
  const errorText = useErrorText();
  const { displayDay } = useFormat();
  const { venueId, routes } = useAdmin();
  const [saved, setSaved] = useState<{ others: readonly ProductView[] } | null>(null);
  const [conflict, setConflict] = useState(false);
  const form = useSubmit(
    () => undefined,
    () => {
      setConflict(true);
      void reloaded();
    },
  );
  const fieldError = useFieldError(form.errors);

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const date = formText(new FormData(event.currentTarget), 'basePriceReferenceDate');
    setSaved(null);
    setConflict(false);
    if (date === '') {
      form.setErrors({ basePriceReferenceDate: 'required' });
      return;
    }
    if (date === venue.basePriceReferenceDate) {
      form.setErrors({ basePriceReferenceDate: 'nothing_to_update' });
      return;
    }
    void form.submit(
      check(venueBasePriceDateSchema, { basePriceReferenceDate: date }),
      async (body) => {
        await call(
          api().PUT('/api/v1/venues/{venueId}/base-price-date', {
            params: { path: { venueId }, header: { 'If-Match': ifMatch(venue.version) } },
            body,
          }),
        );
        const menu = await call(
          api().GET('/api/v1/venues/{venueId}/menu', { params: { path: { venueId } } }),
        );
        await reloaded();
        setSaved({ others: ofAnotherDay(menu.products, menu.basePriceReferenceDate) });
      },
    );
  };

  return (
    <form
      className="choice-group tf-stack admin-fieldset"
      aria-labelledby="base-price-date-title"
      data-testid="base-price-date"
      onSubmit={submit}
      noValidate
    >
      <h3 id="base-price-date-title">{t('dateTitle')}</h3>
      <p className="muted">{t('dateHint')}</p>
      <div className="base-price-date">
        <TextField
          key={venue.basePriceReferenceDate}
          label={t('referenceDate')}
          name="basePriceReferenceDate"
          type="date"
          defaultValue={venue.basePriceReferenceDate}
          error={fieldError('basePriceReferenceDate')}
        />
        <Button type="submit" busy={form.busy}>
          {t('saveDate')}
        </Button>
      </div>
      {conflict ? (
        <Alert tone="danger" live="alert">
          {tc('conflict')}
        </Alert>
      ) : null}
      {form.failure === null ? null : (
        <Alert tone="danger" live="alert">
          {errorText(form.failure)}
        </Alert>
      )}
      {saved === null ? null : saved.others.length === 0 ? (
        <Alert tone="success" live="status">
          {t('dateSaved')}
        </Alert>
      ) : (
        <div data-testid="base-price-others">
          <Alert tone="warning" live="status">
            <p>{t('othersTitle', { count: saved.others.length })}</p>
            <ul>
              {saved.others.map((product) => (
                <li key={product.id}>
                  {product.name.hr} ({displayDay(product.basePriceDate ?? '')})
                </li>
              ))}
            </ul>
            <p>
              <Link href={routes.basePrices(venueId)}>{t('openEntry')}</Link>
            </p>
          </Alert>
        </div>
      )}
    </form>
  );
}
