'use client';

import { uuidv7 } from '@tableflow/shared';
import { Alert, Badge, Button, Chip, Dialog, ProductImage, TextField } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { type CatalogImported, type VenueCatalogItem, api, call } from '../../lib/api.ts';
import { productIcon } from '../../lib/product-icon.ts';
import { apiUrl } from '../../lib/admin/urls.ts';
import { useResource } from '../../lib/admin/use-resource.ts';
import { matchesCatalogSearch } from '../../lib/platform/catalog.ts';
import { useErrorText } from '../error-text.tsx';

/**
 * "Dodaj iz kataloga" (A-194): the platform picks catalogue products for this
 * venue. Each becomes the venue's own product, price 0 and hidden until it is
 * priced; one already in the menu is skipped unless "Dodaj ipak" is ticked.
 * One Idempotency-Key per choice: sending the same choice again (a lost
 * answer, a second click) is the same import, never a second one.
 */
export function CatalogImportDialog({
  open,
  venueId,
  onClose,
  onImported,
}: {
  readonly open: boolean;
  readonly venueId: string;
  readonly onClose: () => void;
  readonly onImported: (result: CatalogImported) => void;
}) {
  // Remounted on every opening: a fresh catalogue, nothing chosen.
  return open ? <ImportForm venueId={venueId} onClose={onClose} onImported={onImported} /> : null;
}

function ImportForm({
  venueId,
  onClose,
  onImported,
}: {
  readonly venueId: string;
  readonly onClose: () => void;
  readonly onImported: (result: CatalogImported) => void;
}) {
  const t = useTranslations();
  const tm = useTranslations('admin.menu');
  const errorText = useErrorText();
  const { state } = useResource(
    () =>
      call(
        api().GET('/api/v1/platform/venues/{venueId}/menu/catalog', {
          params: { path: { venueId } },
        }),
      ),
    [venueId],
  );
  const [query, setQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string | null>(null);
  const [chosen, setChosen] = useState<readonly string[]>([]);
  const [again, setAgain] = useState<readonly string[]>([]);
  const [key, setKey] = useState(() => uuidv7());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  const catalog = state.status === 'ready' ? state.value : null;
  const shown = (catalog?.items ?? []).filter(
    (item) =>
      (categoryFilter === null || item.categoryId === categoryFilter) &&
      matchesCatalogSearch(item, query),
  );
  // A different choice is a different request: it gets its own key.
  const choose = (next: readonly string[], nextAgain: readonly string[] = again) => {
    setChosen(next);
    setAgain(nextAgain);
    setKey(uuidv7());
    setFailure(null);
  };
  const toggle = (item: VenueCatalogItem) => {
    choose(chosen.includes(item.id) ? chosen.filter((id) => id !== item.id) : [...chosen, item.id]);
  };

  const send = async () => {
    setBusy(true);
    setFailure(null);
    try {
      const result = await call(
        api().POST('/api/v1/platform/venues/{venueId}/menu/catalog-import', {
          params: { path: { venueId }, header: { 'Idempotency-Key': key } },
          body: {
            items: chosen.map((id) => ({
              catalogItemId: id,
              ...(again.includes(id) ? { allowDuplicate: true } : {}),
            })),
          },
        }),
      );
      onImported(result);
    } catch (error) {
      // The same key stays: trying again repeats THIS import, never a second one.
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };

  const targetText = (item: VenueCatalogItem) =>
    item.target.kind === 'new'
      ? tm('importTargetNew', { name: item.target.name.hr })
      : item.target.hidden
        ? tm('importTargetExistingHidden', { name: item.target.name.hr })
        : tm('importTargetExisting', { name: item.target.name.hr });

  return (
    <Dialog
      open
      title={tm('importTitle')}
      variant="sheet"
      className="catalog-import"
      onClose={onClose}
      closeLabel={t('common.close')}
      actions={
        <>
          <span role="status" className="muted">
            {tm('importSelected', { count: chosen.length })}
          </span>
          <Button variant="secondary" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button busy={busy} disabled={chosen.length === 0} onClick={() => void send()}>
            {tm('importAdd')}
          </Button>
        </>
      }
    >
      {state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {catalog === null ? null : (
        <div className="tf-stack">
          <TextField
            label={tm('importSearch')}
            name="q"
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
            }}
          />
          <div className="row-actions" role="group" aria-label={tm('categories')}>
            <Chip
              pressed={categoryFilter === null}
              onClick={() => {
                setCategoryFilter(null);
              }}
            >
              {tm('importAll')}
            </Chip>
            {catalog.categories.map((category) => (
              <Chip
                key={category.id}
                pressed={categoryFilter === category.id}
                onClick={() => {
                  setCategoryFilter(category.id);
                }}
              >
                {category.name.hr}
              </Chip>
            ))}
          </div>
          {catalog.items.length === 0 ? <p>{tm('importEmpty')}</p> : null}
          {catalog.items.length > 0 && shown.length === 0 ? <p>{tm('importNoneFound')}</p> : null}
          <ul className="catalog-import__list tf-stack">
            {shown.map((item) => {
              const inMenu = item.alreadyInMenu > 0;
              const allowed = !inMenu || again.includes(item.id);
              return (
                <li
                  key={item.id}
                  className="catalog-import__item"
                  data-testid="catalog-import-item"
                >
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={chosen.includes(item.id)}
                      disabled={!allowed}
                      onChange={() => {
                        toggle(item);
                      }}
                    />
                    {item.imagePath === null ? (
                      <ProductImage
                        src={null}
                        icon={productIcon(item.name.hr, undefined)}
                        size="sm"
                      />
                    ) : (
                      <img className="thumb" src={apiUrl(item.imagePath)} alt="" />
                    )}
                    <span>{item.name.hr}</span>
                  </label>
                  <span className="muted">{targetText(item)}</span>
                  {inMenu ? (
                    <span className="row-actions">
                      <Badge tone="warning">{tm('importAlready')}</Badge>
                      <label className="checkbox">
                        <input
                          type="checkbox"
                          checked={again.includes(item.id)}
                          onChange={() => {
                            const nextAgain = again.includes(item.id)
                              ? again.filter((id) => id !== item.id)
                              : [...again, item.id];
                            choose(
                              nextAgain.includes(item.id)
                                ? chosen
                                : chosen.filter((id) => id !== item.id),
                              nextAgain,
                            );
                          }}
                        />
                        {tm('importAgain')}
                      </label>
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <p className="muted">{tm('importPriceNote')}</p>
          {failure === null ? null : (
            <Alert tone="danger" live="alert">
              {errorText(failure)}
            </Alert>
          )}
        </div>
      )}
    </Dialog>
  );
}
