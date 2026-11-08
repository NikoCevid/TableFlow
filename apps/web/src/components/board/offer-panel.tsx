'use client';

import { Alert, Button, Dialog, Switch, TextField } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { api, call } from '../../lib/api.ts';
import { type OfferSection, offerSections } from '../../lib/board-offer.ts';
import { useErrorText } from '../error-text.tsx';

type Menu = Parameters<typeof offerSections>[0];

/**
 * "Ponuda": every product on offer with a large switch. Read again whenever it
 * opens and whenever something changes (`revision`), so what a colleague or the
 * administration changed shows too.
 */
export function OfferPanel({
  venueId,
  open,
  revision,
  notice,
  onChange,
  onClose,
}: {
  readonly venueId: string;
  readonly open: boolean;
  /** Changes when the menu should be read again. */
  readonly revision: unknown;
  /** The undo notice: the page behind a modal dialog cannot be reached. */
  readonly notice: ReactNode;
  readonly onChange: (productId: string, name: string, available: boolean) => Promise<void>;
  readonly onClose: () => void;
}) {
  const t = useTranslations('board.offer');
  const errorText = useErrorText();
  const [menu, setMenu] = useState<Menu | null>(null);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [changes, setChanges] = useState(0);
  // Answers are kept in the order the requests were made.
  const latest = useRef(0);

  useEffect(() => {
    if (!open) return;
    latest.current += 1;
    const mine = latest.current;
    call(api().GET('/api/v1/venues/{venueId}/menu', { params: { path: { venueId } } })).then(
      (result) => {
        if (mine === latest.current) setMenu(result);
      },
      (failure: unknown) => {
        if (mine === latest.current) setError(failure);
      },
    );
  }, [open, venueId, revision, changes]);

  const sections: readonly OfferSection[] = useMemo(
    () => (menu === null ? [] : offerSections(menu, query)),
    [menu, query],
  );

  const toggle = async (productId: string, name: string, available: boolean) => {
    setBusy(productId);
    setError(null);
    try {
      await onChange(productId, name, available);
      setChanges((n) => n + 1);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog
      open={open}
      title={t('title')}
      onClose={onClose}
      actions={
        <Button variant="secondary" onClick={onClose}>
          {t('close')}
        </Button>
      }
    >
      <div className="tf-stack offer-panel">
        {notice}
        {error === null ? null : (
          <Alert tone="danger" live="alert">
            {errorText(error)}
          </Alert>
        )}
        <TextField
          label={t('search')}
          type="search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
        />
        {menu === null ? <p role="status">{t('loading')}</p> : null}
        {menu !== null && sections.length === 0 ? <p>{t('none')}</p> : null}
        {sections.map((section) => (
          <section key={section.id} aria-label={section.name}>
            <h3>{section.name}</h3>
            <ul className="offer-list">
              {section.products.map((product) => (
                <li key={product.id} className="offer-row" data-testid="offer-product">
                  <span>{product.name}</span>
                  <Switch
                    label={product.name}
                    checked={product.available}
                    onText={t('available')}
                    offText={t('soldOut')}
                    busy={busy === product.id}
                    onChange={(available) => void toggle(product.id, product.name, available)}
                  />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
