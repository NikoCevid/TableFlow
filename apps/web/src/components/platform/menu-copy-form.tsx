'use client';

import { ApiError } from '@tableflow/api-client';
import { Alert, Button } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useState } from 'react';
import { useResource } from '../../lib/admin/use-resource.ts';
import { api, call } from '../../lib/api.ts';
import { formText } from '../../lib/form.ts';
import { useErrorText } from '../error-text.tsx';

export interface MenuCopyResult {
  readonly categories: number;
  readonly products: number;
  readonly images: number;
  readonly withPrices: boolean;
}

/**
 * "Kopiraj meni iz drugog lokala" (A-190): the source venue, with prices or
 * without (then every product starts hidden at 0), with images or without.
 * Only into an empty menu; the source never changes.
 */
export function MenuCopyForm({
  venueId,
  submitLabel,
  onCopied,
  allowEmpty = false,
  onEmpty,
}: {
  readonly venueId: string;
  readonly submitLabel: string;
  readonly onCopied: (result: MenuCopyResult | 'already') => void;
  /** The wizard offers "Prazan meni" as well. */
  readonly allowEmpty?: boolean;
  readonly onEmpty?: () => void;
}) {
  const tc = useTranslations('platform.copy');
  const errorText = useErrorText();
  const venues = useResource(
    () => call(api().GET('/api/v1/platform/venues', { params: { query: { limit: 100 } } })),
    [],
  );
  const [mode, setMode] = useState<'empty' | 'copy'>(allowEmpty ? 'empty' : 'copy');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const sources =
    venues.state.status === 'ready'
      ? venues.state.value.filter((venue) => venue.id !== venueId)
      : [];

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mode === 'empty') {
      onEmpty?.();
      return;
    }
    const form = new FormData(event.currentTarget);
    const fromVenueId = formText(form, 'fromVenueId');
    setBusy(true);
    setFailure(null);
    try {
      const result = await call(
        api().POST('/api/v1/platform/venues/{venueId}/menu/copy', {
          params: { path: { venueId } },
          body: {
            fromVenueId,
            withPrices: form.get('withPrices') === 'on',
            withImages: form.get('withImages') === 'on',
          },
        }),
      );
      onCopied(result);
    } catch (error) {
      // Copied already (a repeat after a lost answer): the menu is there.
      if (
        error instanceof ApiError &&
        (error.details as { reason?: unknown } | undefined)?.reason === 'menu_not_empty'
      ) {
        onCopied('already');
      } else {
        setFailure(error);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="tf-stack menu-copy" onSubmit={(event) => void submit(event)} noValidate>
      {allowEmpty ? (
        <fieldset className="tf-stack">
          <legend className="tf-field__label">{tc('how')}</legend>
          <label className="tf-check">
            <input
              type="radio"
              name="mode"
              value="empty"
              checked={mode === 'empty'}
              onChange={() => {
                setMode('empty');
              }}
            />
            <span>{tc('empty')}</span>
          </label>
          <label className="tf-check">
            <input
              type="radio"
              name="mode"
              value="copy"
              checked={mode === 'copy'}
              onChange={() => {
                setMode('copy');
              }}
            />
            <span>{tc('copy')}</span>
          </label>
        </fieldset>
      ) : null}
      {mode === 'copy' ? (
        <>
          <label className="tf-field">
            <span className="tf-field__label">{tc('from')}</span>
            <select className="tf-select" name="fromVenueId" required>
              {sources.map((venue) => (
                <option key={venue.id} value={venue.id}>
                  {venue.name}
                  {venue.city === null ? '' : ` · ${venue.city}`}
                </option>
              ))}
            </select>
          </label>
          <label className="tf-check">
            <input type="checkbox" name="withPrices" defaultChecked />
            <span>{tc('withPrices')}</span>
          </label>
          <p className="muted">{tc('withoutPricesHint')}</p>
          <label className="tf-check">
            <input type="checkbox" name="withImages" defaultChecked />
            <span>{tc('withImages')}</span>
          </label>
          <p className="muted">{tc('sourceUntouched')}</p>
        </>
      ) : null}
      {failure === null ? null : (
        <Alert tone="danger" live="alert">
          {errorText(failure)}
        </Alert>
      )}
      <div>
        <Button type="submit" busy={busy} disabled={mode === 'copy' && sources.length === 0}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
