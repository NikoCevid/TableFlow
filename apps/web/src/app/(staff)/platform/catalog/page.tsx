'use client';

import { ApiError } from '@tableflow/api-client';
import { SUPPORTED_LOCALES } from '@tableflow/types';
import { Alert, Button, Chip, ProductImage, TextField } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { ConfirmDialog } from '../../../../components/admin/confirm-dialog.tsx';
import { useErrorText } from '../../../../components/error-text.tsx';
import {
  CatalogCategoryDialog,
  CatalogItemDialog,
} from '../../../../components/platform/catalog-dialogs.tsx';
import { EnglishName } from '../../../../components/platform/name-suggestion.tsx';
import { PlatformFrame } from '../../../../components/platform/platform-frame.tsx';
import { type CatalogCategory, type CatalogItem, api, call, ifMatch } from '../../../../lib/api.ts';
import { useResource } from '../../../../lib/admin/use-resource.ts';
import { apiUrl } from '../../../../lib/admin/urls.ts';
import { DEFAULT_TIME_ZONE } from '../../../../i18n/locales.ts';
import { useFormat } from '../../../../lib/use-format.ts';
import { ROUTES } from '../../../../lib/navigation.ts';
import { matchesCatalogSearch } from '../../../../lib/platform/catalog.ts';
import { productIcon } from '../../../../lib/product-icon.ts';
import { useStaffSession } from '../../../../lib/use-staff-session.ts';

type Removal =
  | { readonly kind: 'item'; readonly item: CatalogItem }
  | { readonly kind: 'category'; readonly category: CatalogCategory };

/**
 * The platform's product catalogue (A-194): products entered once and added to
 * venues from their workspace ("Dodaj iz kataloga"). Platform administrators
 * only; the API and the database refuse everyone else.
 */
export default function CatalogPage() {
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
  return <Catalog />;
}

function Catalog() {
  const { displayDateTime } = useFormat();
  const t = useTranslations();
  const tc = useTranslations('platform.catalog');
  const errorText = useErrorText();
  const { state, reload } = useResource(() => call(api().GET('/api/v1/platform/catalog')), []);
  const [query, setQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string | null>(null);
  const [item, setItem] = useState<CatalogItem | 'new' | null>(null);
  const [category, setCategory] = useState<CatalogCategory | 'new' | null>(null);
  // A-218: the proposed English name "Ispravi" opens the form with; which one is being saved.
  const [proposedEn, setProposedEn] = useState<string | undefined>(undefined);
  const [naming, setNaming] = useState<string | null>(null);
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<unknown>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const notEmpty =
    removeError instanceof ApiError && removeError.details.reason === 'category_not_empty';
  const catalog = state.status === 'ready' ? state.value : null;
  const categories = catalog?.categories ?? [];
  const categoryName = (id: string) => categories.find((entry) => entry.id === id)?.name.hr ?? '';
  const shown = (catalog?.items ?? []).filter(
    (entry) =>
      (categoryFilter === null || entry.categoryId === categoryFilter) &&
      matchesCatalogSearch(entry, query),
  );

  const closeForms = () => {
    setItem(null);
    setCategory(null);
    setProposedEn(undefined);
  };
  const done = (text: string) => {
    closeForms();
    setNotice({ ok: true, text });
    reload();
  };
  const conflict = () => {
    closeForms();
    setNotice({ ok: false, text: t('common.conflict') });
    reload();
  };

  /** "Potvrdi" beside a proposal (A-218): the one thing that saves it. */
  const confirmEnglish = async (
    kind: Removal['kind'],
    entry: CatalogItem | CatalogCategory,
    en: string,
  ) => {
    setNaming(entry.id);
    const header = { 'If-Match': ifMatch(entry.version) };
    const body = { name: { ...entry.name, en } };
    try {
      await (kind === 'item'
        ? call(
            api().PATCH('/api/v1/platform/catalog/items/{itemId}', {
              params: { path: { itemId: entry.id }, header },
              body,
            }),
          )
        : call(
            api().PATCH('/api/v1/platform/catalog/categories/{categoryId}', {
              params: { path: { categoryId: entry.id }, header },
              body,
            }),
          ));
      done(tc('suggestionSaved', { name: entry.name.hr, english: en }));
    } catch (error) {
      if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') conflict();
      else setNotice({ ok: false, text: errorText(error) });
    } finally {
      setNaming(null);
    }
  };

  const remove = async () => {
    if (removal === null) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      if (removal.kind === 'item') {
        await call(
          api().DELETE('/api/v1/platform/catalog/items/{itemId}', {
            params: {
              path: { itemId: removal.item.id },
              header: { 'If-Match': ifMatch(removal.item.version) },
            },
          }),
        );
      } else {
        await call(
          api().DELETE('/api/v1/platform/catalog/categories/{categoryId}', {
            params: {
              path: { categoryId: removal.category.id },
              header: { 'If-Match': ifMatch(removal.category.version) },
            },
          }),
        );
      }
      setRemoval(null);
      done(tc('saved'));
    } catch (error) {
      setRemoveError(error);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <PlatformFrame title={tc('title')}>
      <section className="admin-section catalog" aria-labelledby="catalog-title">
        <div className="admin-section__head">
          {/* A-214, 6: the top bar names the page; this section holds its products. */}
          <h2 id="catalog-title" className="admin-title">
            {tc('itemsTitle')}
          </h2>
          <div className="row-actions">
            <Button
              variant="secondary"
              onClick={() => {
                setCategory('new');
              }}
            >
              {tc('newCategory')}
            </Button>
            <Button
              disabled={categories.length === 0}
              onClick={() => {
                setItem('new');
              }}
            >
              {tc('newItem')}
            </Button>
          </div>
        </div>
        <p className="muted">{tc('intro')}</p>
        {catalog !== null && categories.length === 0 ? (
          <p className="catalog-hint">{tc('noCategoryHint')}</p>
        ) : null}
        {notice === null ? null : (
          <Alert
            tone={notice.ok ? 'success' : 'danger'}
            live={notice.ok ? 'status' : 'alert'}
            closeLabel={t('common.close')}
            onClose={() => {
              setNotice(null);
            }}
          >
            {notice.text}
          </Alert>
        )}
        {state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
        {state.status === 'error' ? (
          <Alert tone="danger" live="alert">
            {errorText(state.error)}
          </Alert>
        ) : null}
        {catalog === null ? null : catalog.items.length === 0 ? (
          // A-214, 6: nothing to search or filter yet: only what to do first.
          <p className="catalog-empty">{tc('empty')}</p>
        ) : (
          <div className="catalog-tools">
            <div role="search" className="platform-search">
              <TextField
                label={tc('search')}
                name="q"
                type="search"
                value={query}
                onChange={(event) => {
                  setQuery(event.currentTarget.value);
                }}
              />
            </div>
            <div className="row-actions" role="group" aria-label={tc('categoriesLabel')}>
              <Chip
                pressed={categoryFilter === null}
                onClick={() => {
                  setCategoryFilter(null);
                }}
              >
                {tc('all')}
              </Chip>
              {categories.map((entry) => (
                <Chip
                  key={entry.id}
                  pressed={categoryFilter === entry.id}
                  onClick={() => {
                    setCategoryFilter(entry.id);
                  }}
                >
                  {entry.name.hr}
                </Chip>
              ))}
            </div>
            <p role="status" className="muted">
              {tc('count', { count: shown.length })}
            </p>
            {shown.length === 0 ? <p>{tc('noneFound')}</p> : null}
            {shown.length === 0 ? null : (
              // A-214, 6: on a narrow screen the table scrolls on its own, not the page.
              <div className="table-scroll">
                <table className="tf-table" data-testid="catalog-items">
                  <thead>
                    <tr>
                      <th scope="col">{tc('image')}</th>
                      <th scope="col">{tc('name')}</th>
                      <th scope="col">{tc('languages')}</th>
                      <th scope="col">{tc('category')}</th>
                      <th scope="col">{tc('updated')}</th>
                      <th scope="col">{t('common.actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((entry) => (
                      <tr key={entry.id} data-testid="catalog-item" data-name={entry.name.hr}>
                        <td>
                          {entry.imagePath === null ? (
                            <ProductImage
                              src={null}
                              icon={productIcon(entry.name.hr, categoryName(entry.categoryId))}
                              size="sm"
                            />
                          ) : (
                            <img className="thumb" src={apiUrl(entry.imagePath)} alt="" />
                          )}
                        </td>
                        <th scope="row">
                          {entry.name.hr}
                          <EnglishName
                            name={entry.name}
                            busy={naming === entry.id}
                            onConfirm={(en) => void confirmEnglish('item', entry, en)}
                            onCorrect={(en) => {
                              setProposedEn(en);
                              setItem(entry);
                            }}
                          />
                        </th>
                        <td>
                          {SUPPORTED_LOCALES.filter((locale) => entry.name[locale] !== undefined)
                            .map((locale) => locale.toUpperCase())
                            .join(' ')}
                        </td>
                        <td>{categoryName(entry.categoryId)}</td>
                        <td>{displayDateTime(entry.updatedAt, DEFAULT_TIME_ZONE)}</td>
                        <td>
                          <div className="row-actions">
                            <Button
                              variant="secondary"
                              onClick={() => {
                                setItem(entry);
                              }}
                            >
                              {t('common.edit')}
                            </Button>
                            <Button
                              variant="ghost"
                              onClick={() => {
                                setRemoveError(null);
                                setRemoval({ kind: 'item', item: entry });
                              }}
                            >
                              {tc('remove')}
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>
      {catalog === null ? null : (
        <section className="admin-section" aria-labelledby="catalog-categories">
          <h2 id="catalog-categories" className="admin-title">
            {tc('categoriesLabel')}
          </h2>
          {categories.length === 0 ? <p className="muted">{tc('noCategories')}</p> : null}
          <ul className="catalog-categories">
            {categories.map((entry) => (
              <li key={entry.id} data-testid="catalog-category">
                <span className="catalog-categories__name">
                  {entry.name.hr}
                  <EnglishName
                    name={entry.name}
                    busy={naming === entry.id}
                    onConfirm={(en) => void confirmEnglish('category', entry, en)}
                    onCorrect={(en) => {
                      setProposedEn(en);
                      setCategory(entry);
                    }}
                  />
                </span>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setCategory(entry);
                  }}
                >
                  {t('common.edit')}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setRemoveError(null);
                    setRemoval({ kind: 'category', category: entry });
                  }}
                >
                  {tc('remove')}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <CatalogItemDialog
        item={item}
        categories={categories}
        proposedEn={proposedEn}
        onClose={closeForms}
        onSaved={() => {
          done(tc('saved'));
        }}
        onConflict={conflict}
      />
      <CatalogCategoryDialog
        category={category}
        proposedEn={proposedEn}
        onClose={closeForms}
        onSaved={() => {
          done(tc('saved'));
        }}
        onConflict={conflict}
      />
      <ConfirmDialog
        open={removal !== null}
        title={removal?.kind === 'category' ? tc('removeCategory') : tc('removeItem')}
        body={
          removal === null
            ? ''
            : removal.kind === 'item'
              ? tc('removeItemBody', { name: removal.item.name.hr })
              : tc('removeCategoryBody', { name: removal.category.name.hr })
        }
        confirmLabel={tc('remove')}
        busy={removing}
        error={notEmpty ? null : removeError}
        onConfirm={() => void remove()}
        onClose={() => {
          setRemoval(null);
        }}
      >
        {notEmpty ? (
          <Alert tone="warning" live="alert">
            {tc('categoryNotEmpty')}
          </Alert>
        ) : null}
      </ConfirmDialog>
    </PlatformFrame>
  );
}
