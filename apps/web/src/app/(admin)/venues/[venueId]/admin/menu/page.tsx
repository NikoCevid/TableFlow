'use client';

import { ApiError } from '@tableflow/api-client';
import { Alert, Badge, Button, ProductImage } from '@tableflow/ui';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { useRef, useState } from 'react';
import { useAdmin } from '../../../../../../components/admin/admin-context.tsx';
import { ConfirmDialog } from '../../../../../../components/admin/confirm-dialog.tsx';
import {
  BasePriceDialog,
  CategoryDialog,
  GroupDialog,
  ModifierDialog,
  ProductDialog,
} from '../../../../../../components/admin/menu-dialogs.tsx';
import { useErrorText } from '../../../../../../components/error-text.tsx';
import { CatalogImportDialog } from '../../../../../../components/platform/catalog-import-dialog.tsx';
import { MenuCopyForm } from '../../../../../../components/platform/menu-copy-form.tsx';
import {
  type CategoryView,
  type ModifierGroupView,
  type ModifierView,
  type ProductView,
  api,
  call,
  ifMatch,
} from '../../../../../../lib/api.ts';
import { toLocale } from '../../../../../../i18n/locales.ts';
import { can } from '../../../../../../lib/admin/permissions.ts';
import { apiUrl } from '../../../../../../lib/admin/urls.ts';
import { productIcon } from '../../../../../../lib/product-icon.ts';
import { useResource } from '../../../../../../lib/admin/use-resource.ts';
import { withoutBasePrice } from '../../../../../../lib/admin/base-price.ts';
import { parsePrice, priceInput } from '../../../../../../lib/admin/money-input.ts';
import { useFormat } from '../../../../../../lib/use-format.ts';
import { type I18nText, hasEnglish } from '../../../../../../lib/admin/i18n-text.ts';

type Pending =
  | { readonly kind: 'deleteCategory'; readonly category: CategoryView }
  | { readonly kind: 'deleteProduct'; readonly product: ProductView }
  | { readonly kind: 'hideProduct'; readonly product: ProductView }
  | { readonly kind: 'deleteGroup'; readonly group: ModifierGroupView }
  | {
      readonly kind: 'deleteModifier';
      readonly group: ModifierGroupView;
      readonly modifier: ModifierView;
    };

export default function MenuPage() {
  const { displayDay, displayMoney } = useFormat();
  const t = useTranslations();
  const tb = useTranslations('admin.basePrice');
  const tm = useTranslations('admin.menu');
  const errorText = useErrorText();
  const { venueId, access, routes } = useAdmin();
  // A-213: the menu is set up by the platform; the owner changes a price and
  // marks a product sold out, nothing else. The server checks it again.
  const mayWrite = can(access, 'menu.write');
  const mayPrice = mayWrite || can(access, 'menu.price');
  const mayAvailability = can(access, 'menu.availability');
  // A-225: the owner too; the platform has the fields in the product's form.
  const mayBasePrice = can(access, 'menu.base_price');
  // "Postavi cijene" from the overview (A-194): only the products without a price.
  const filter = useSearchParams().get('filter');
  const unpricedOnly = filter === 'unpriced';
  // "Prikaži ih" (A-216): only the products without an English name.
  const untranslatedOnly = filter === 'untranslated';
  const filtered = unpricedOnly || untranslatedOnly;
  const { state, reload, reloaded } = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}/menu', { params: { path: { venueId } } })),
    [venueId],
  );
  const [category, setCategory] = useState<CategoryView | 'new' | null>(null);
  const [product, setProduct] = useState<{
    product: ProductView | null;
    categoryId: string;
  } | null>(null);
  const [basePrice, setBasePrice] = useState<ProductView | null>(null);
  const [group, setGroup] = useState<ModifierGroupView | 'new' | null>(null);
  const [modifier, setModifier] = useState<{
    group: ModifierGroupView;
    modifier: ModifierView | null;
  } | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  // "Dodaj iz kataloga": the platform's only (A-194).
  const [importing, setImporting] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  // A row waits for its change AND the reload: a second click must use the new version.
  const [busyId, setBusyId] = useState<string | null>(null);

  const conflict = () => {
    setCategory(null);
    setProduct(null);
    setBasePrice(null);
    setGroup(null);
    setModifier(null);
    setNotice({ ok: false, text: t('common.conflict') });
    reload();
  };
  const saved = () => {
    setCategory(null);
    setProduct(null);
    setBasePrice(null);
    setGroup(null);
    setModifier(null);
    setNotice({ ok: true, text: t('common.saved') });
    reload();
  };

  // Sold out or back: the narrow route the board uses too (owner, waiter, platform).
  const setAvailable = async (target: ProductView, available: boolean) => {
    setNotice(null);
    setBusyId(target.id);
    try {
      await call(
        api().PATCH('/api/v1/venues/{venueId}/products/{productId}/availability', {
          params: { path: { venueId, productId: target.id } },
          body: { available },
        }),
      );
    } catch (error) {
      const versionConflict = error instanceof ApiError && error.code === 'VERSION_CONFLICT';
      setNotice({ ok: false, text: versionConflict ? t('common.conflict') : errorText(error) });
    }
    await reloaded();
    setBusyId(null);
  };

  const menu = state.status === 'ready' ? state.value : null;
  const currency = menu?.currency ?? 'EUR';
  const missingBasePrice =
    menu === null ? 0 : withoutBasePrice(menu.products, menu.categories).length;

  return (
    <section>
      <div className="admin-section__head">
        <h2 className="admin-title">{tm('title')}</h2>
      </div>
      {notice === null ? null : (
        <Alert
          tone={notice.ok ? 'success' : 'danger'}
          live={notice.ok ? 'status' : 'alert'}
          className="board-notice"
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
      {menu !== null &&
      access.roles === null &&
      menu.categories.length === 0 &&
      menu.products.length === 0 &&
      menu.modifierGroups.length === 0 ? (
        // The platform sets a new venue up: its empty menu can be copied (A-190).
        <section className="admin-section tf-card" aria-labelledby="menu-copy-title">
          <h3 id="menu-copy-title">{tm('copyTitle')}</h3>
          <MenuCopyForm
            venueId={venueId}
            submitLabel={tm('copyNow')}
            onCopied={() => {
              setNotice({ ok: true, text: tm('copied') });
              reload();
            }}
          />
        </section>
      ) : null}
      {menu === null ? null : (
        <>
          {filtered ? (
            <Alert tone="warning" className="board-notice">
              {unpricedOnly ? tm('filterUnpriced') : tm('filterUntranslated')}{' '}
              <Link href={routes.menu(venueId)}>{tm('filterAll')}</Link>
            </Alert>
          ) : null}
          {mayBasePrice && missingBasePrice > 0 ? (
            <div data-testid="base-price-warning">
              {/* Always there, not news: the live region is for what was just saved. */}
              <Alert tone="warning" live="none" className="board-notice">
                {tb('missing', { count: missingBasePrice })}{' '}
                <Link href={`${routes.basePrices(venueId)}?filter=missing`}>{tb('enterThem')}</Link>
              </Alert>
            </div>
          ) : null}
          <section className="admin-section" aria-labelledby="menu-categories">
            <div className="admin-section__head">
              <h3 id="menu-categories">{tm('categories')}</h3>
              <div className="row-actions">
                {mayBasePrice && menu.products.length > 0 ? (
                  <Link
                    className="tf-button tf-button--secondary"
                    href={routes.basePrices(venueId)}
                  >
                    {tb('entryTitle')}
                  </Link>
                ) : null}
                {access.roles === null ? (
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setImporting(true);
                    }}
                  >
                    {tm('fromCatalog')}
                  </Button>
                ) : null}
                {mayWrite ? (
                  <Button
                    onClick={() => {
                      setCategory('new');
                    }}
                  >
                    {tm('addCategory')}
                  </Button>
                ) : null}
              </div>
            </div>
            {menu.categories.length === 0 ? <p>{tm('empty')}</p> : null}
            {menu.categories.map((cat) => {
              const products = menu.products.filter(
                (p) =>
                  p.categoryId === cat.id &&
                  (!unpricedOnly || p.priceGross === 0) &&
                  (!untranslatedOnly || !hasEnglish(p.name)),
              );
              if (filtered && products.length === 0) return null;
              return (
                <section
                  key={cat.id}
                  className="admin-section admin-category"
                  aria-labelledby={`category-${cat.id}`}
                  data-testid="menu-category"
                >
                  <div className="admin-section__head">
                    <h4 id={`category-${cat.id}`}>
                      {cat.name.hr}{' '}
                      {cat.active ? null : <Badge tone="warning">{tm('hidden')}</Badge>}
                      <EnglishName name={cat.name} />
                    </h4>
                    {mayWrite ? (
                      <div className="row-actions">
                        <Button
                          variant="secondary"
                          onClick={() => {
                            setProduct({ product: null, categoryId: cat.id });
                          }}
                        >
                          {tm('addProduct')}
                        </Button>
                        <Button
                          variant="secondary"
                          onClick={() => {
                            setCategory(cat);
                          }}
                        >
                          {t('common.edit')}
                        </Button>
                        <Button
                          variant="ghost"
                          onClick={() => {
                            setPending({ kind: 'deleteCategory', category: cat });
                          }}
                        >
                          {t('common.delete')}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                  {products.length === 0 ? (
                    <p className="muted">{tm('emptyCategory')}</p>
                  ) : (
                    <table className="tf-table">
                      <thead>
                        <tr>
                          <th scope="col">{tm('image')}</th>
                          <th scope="col">{tm('productName')}</th>
                          <th scope="col">{tm('price', { currency })}</th>
                          <th scope="col">{t('common.actions')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {products.map((item) => (
                          <tr key={item.id} data-testid="menu-product" data-name={item.name.hr}>
                            <td>
                              {item.imagePath === null ? (
                                <>
                                  <ProductImage
                                    src={null}
                                    icon={productIcon(item.name.hr, cat.name.hr)}
                                    size="sm"
                                  />
                                  <span className="tf-visually-hidden">{tm('noImage')}</span>
                                </>
                              ) : (
                                <img className="thumb" src={apiUrl(item.imagePath)} alt="" />
                              )}
                            </td>
                            <th scope="row">
                              {item.name.hr}{' '}
                              {item.active ? null : <Badge tone="warning">{tm('hidden')}</Badge>}{' '}
                              {item.available ? null : (
                                <Badge tone="warning">{tm('soldOut')}</Badge>
                              )}{' '}
                              {item.priceGross === 0 ? (
                                <Badge tone="warning">{tm('noPrice')}</Badge>
                              ) : null}
                              <EnglishName name={item.name} />
                            </th>
                            <td>
                              {mayPrice ? (
                                <PriceCell
                                  product={item}
                                  viaPriceRoute={!mayWrite}
                                  busy={busyId === item.id}
                                  onSaved={() => {
                                    setNotice({
                                      ok: true,
                                      text: tm('priceSaved', { name: item.name.hr }),
                                    });
                                    reload();
                                  }}
                                  onFailed={(error) => {
                                    const versionConflict =
                                      error instanceof ApiError &&
                                      error.code === 'VERSION_CONFLICT';
                                    setNotice({
                                      ok: false,
                                      text: versionConflict
                                        ? t('common.conflict')
                                        : errorText(error),
                                    });
                                    reload();
                                  }}
                                />
                              ) : (
                                displayMoney(item.priceGross, currency)
                              )}
                              <span className="admin-cell__sub" data-testid="menu-base-price">
                                {item.basePriceGross === null || item.basePriceDate === null
                                  ? tb('none')
                                  : tb('shown', {
                                      price: displayMoney(item.basePriceGross, currency),
                                      date: displayDay(item.basePriceDate),
                                    })}
                              </span>
                            </td>
                            <td>
                              <div className="row-actions">
                                {mayWrite ? (
                                  <Button
                                    variant="secondary"
                                    disabled={busyId === item.id}
                                    onClick={() => {
                                      setProduct({ product: item, categoryId: item.categoryId });
                                    }}
                                  >
                                    {t('common.edit')}
                                  </Button>
                                ) : null}
                                {mayBasePrice && !mayWrite ? (
                                  <Button
                                    variant="secondary"
                                    disabled={busyId === item.id}
                                    aria-label={tb('priceOf', { name: item.name.hr })}
                                    onClick={() => {
                                      setBasePrice(item);
                                    }}
                                  >
                                    {tb('title')}
                                  </Button>
                                ) : null}
                                {mayAvailability ? (
                                  <Button
                                    variant="secondary"
                                    disabled={busyId === item.id}
                                    onClick={() => void setAvailable(item, !item.available)}
                                  >
                                    {item.available ? tm('markSoldOut') : tm('markAvailable')}
                                  </Button>
                                ) : null}
                                {!mayWrite ? null : item.active ? (
                                  <Button
                                    variant="secondary"
                                    disabled={busyId === item.id}
                                    onClick={() => {
                                      setPending({ kind: 'hideProduct', product: item });
                                    }}
                                  >
                                    {tm('hide')}
                                  </Button>
                                ) : (
                                  <ShowProduct product={item} onDone={reload} />
                                )}
                                {mayWrite ? (
                                  <Button
                                    variant="ghost"
                                    disabled={busyId === item.id}
                                    onClick={() => {
                                      setPending({ kind: 'deleteProduct', product: item });
                                    }}
                                  >
                                    {t('common.delete')}
                                  </Button>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </section>
              );
            })}
          </section>

          <section className="admin-section" aria-labelledby="menu-groups">
            <div className="admin-section__head">
              <h3 id="menu-groups">{tm('groups')}</h3>
              {mayWrite ? (
                <Button
                  onClick={() => {
                    setGroup('new');
                  }}
                >
                  {tm('addGroup')}
                </Button>
              ) : null}
            </div>
            {menu.modifierGroups.length === 0 ? <p>{tm('empty')}</p> : null}
            {menu.modifierGroups.map((grp) => (
              <section
                key={grp.id}
                className="admin-section tf-card"
                aria-labelledby={`group-${grp.id}`}
                data-testid="menu-group"
              >
                <div className="admin-section__head">
                  <h4 id={`group-${grp.id}`}>
                    {grp.name.hr}{' '}
                    <span className="muted">
                      ({tm('minSelect')}: {grp.minSelect}, {tm('maxSelect')}: {grp.maxSelect})
                    </span>{' '}
                    {grp.active ? null : <Badge tone="warning">{tm('hidden')}</Badge>}
                    <EnglishName name={grp.name} />
                  </h4>
                  <div className="row-actions" hidden={!mayWrite}>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setModifier({ group: grp, modifier: null });
                      }}
                    >
                      {tm('addModifier')}
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setGroup(grp);
                      }}
                    >
                      {t('common.edit')}
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setPending({ kind: 'deleteGroup', group: grp });
                      }}
                    >
                      {t('common.delete')}
                    </Button>
                  </div>
                </div>
                {grp.modifiers.length === 0 ? (
                  <p className="muted">{tm('empty')}</p>
                ) : (
                  <table className="tf-table">
                    <thead>
                      <tr>
                        <th scope="col">{tm('modifierName')}</th>
                        <th scope="col">{tm('priceDelta', { currency })}</th>
                        {mayWrite ? <th scope="col">{t('common.actions')}</th> : null}
                      </tr>
                    </thead>
                    <tbody>
                      {grp.modifiers.map((mod) => (
                        <tr key={mod.id} data-testid="menu-modifier" data-name={mod.name.hr}>
                          <th scope="row">
                            {mod.name.hr}{' '}
                            {mod.active ? null : <Badge tone="warning">{tm('hidden')}</Badge>}{' '}
                            {mod.available ? null : <Badge tone="warning">{tm('soldOut')}</Badge>}
                            <EnglishName name={mod.name} />
                          </th>
                          <td>{displayMoney(mod.priceDeltaGross, currency)}</td>
                          {mayWrite ? (
                            <td>
                              <div className="row-actions">
                                <Button
                                  variant="secondary"
                                  onClick={() => {
                                    setModifier({ group: grp, modifier: mod });
                                  }}
                                >
                                  {t('common.edit')}
                                </Button>
                                <Button
                                  variant="ghost"
                                  onClick={() => {
                                    setPending({
                                      kind: 'deleteModifier',
                                      group: grp,
                                      modifier: mod,
                                    });
                                  }}
                                >
                                  {t('common.delete')}
                                </Button>
                              </div>
                            </td>
                          ) : null}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>
            ))}
          </section>

          {access.roles === null ? (
            <CatalogImportDialog
              open={importing}
              venueId={venueId}
              onClose={() => {
                setImporting(false);
              }}
              onImported={(result) => {
                setImporting(false);
                setNotice({
                  ok: true,
                  text: tm('importDone', {
                    added: result.products.length,
                    skipped: result.skipped.length,
                    categories: result.categoriesCreated,
                  }),
                });
                reload();
              }}
            />
          ) : null}
          <CategoryDialog
            category={category}
            onClose={() => {
              setCategory(null);
            }}
            onSaved={saved}
            onConflict={conflict}
          />
          <ProductDialog
            target={product}
            menu={menu}
            onClose={() => {
              setProduct(null);
            }}
            onSaved={saved}
            onConflict={conflict}
          />
          <BasePriceDialog
            product={basePrice}
            referenceDate={menu.basePriceReferenceDate}
            onClose={() => {
              setBasePrice(null);
            }}
            onSaved={saved}
            onConflict={conflict}
          />
          <GroupDialog
            group={group}
            onClose={() => {
              setGroup(null);
            }}
            onSaved={saved}
            onConflict={conflict}
          />
          <ModifierDialog
            target={modifier}
            currency={currency}
            onClose={() => {
              setModifier(null);
            }}
            onSaved={saved}
            onConflict={conflict}
          />
        </>
      )}
      <PendingAction
        pending={pending}
        onClose={() => {
          setPending(null);
        }}
        onDone={() => {
          setPending(null);
          reload();
        }}
        onConflict={() => {
          setPending(null);
          conflict();
        }}
      />
    </section>
  );
}

/** The English name under the Croatian one (A-216): the owner reads it, the platform writes it. */
function EnglishName({ name }: { readonly name: I18nText }) {
  const tm = useTranslations('admin.menu');
  return (
    <span className="menu-english muted" data-testid="english-name">
      {hasEnglish(name) ? (
        <>
          <span aria-hidden="true">EN · </span>
          <span className="tf-visually-hidden">{tm('englishLabel')} </span>
          <span lang="en">{name.en}</span>
        </>
      ) : (
        tm('noEnglish')
      )}
    </span>
  );
}

/** Showing a hidden product again is harmless: no confirmation. */
function ShowProduct({
  product,
  onDone,
}: {
  readonly product: ProductView;
  readonly onDone: () => void;
}) {
  const tm = useTranslations('admin.menu');
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  return (
    <>
      <Button
        variant="secondary"
        busy={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          call(
            api().PATCH('/api/v1/venues/{venueId}/products/{productId}', {
              params: {
                path: { venueId, productId: product.id },
                header: { 'If-Match': ifMatch(product.version) },
              },
              body: { active: true },
            }),
          ).then(
            () => {
              setBusy(false);
              onDone();
            },
            (failure: unknown) => {
              setBusy(false);
              setError(failure);
              onDone();
            },
          );
        }}
      >
        {tm('show')}
      </Button>
      {error === null ? null : (
        <span role="alert" className="tf-field__error">
          {errorText(error)}
        </span>
      )}
    </>
  );
}

function PendingAction({
  pending,
  onClose,
  onDone,
  onConflict,
}: {
  readonly pending: Pending | null;
  readonly onClose: () => void;
  readonly onDone: () => void;
  readonly onConflict: () => void;
}) {
  const tc = useTranslations('common');
  const tm = useTranslations('admin.menu');
  const { venueId } = useAdmin();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const close = () => {
    setError(null);
    onClose();
  };

  const request = (item: Pending): Promise<unknown> => {
    switch (item.kind) {
      case 'deleteCategory':
        return call(
          api().DELETE('/api/v1/venues/{venueId}/categories/{categoryId}', {
            params: {
              path: { venueId, categoryId: item.category.id },
              header: { 'If-Match': ifMatch(item.category.version) },
            },
          }),
        );
      case 'deleteProduct':
        return call(
          api().DELETE('/api/v1/venues/{venueId}/products/{productId}', {
            params: {
              path: { venueId, productId: item.product.id },
              header: { 'If-Match': ifMatch(item.product.version) },
            },
          }),
        );
      case 'hideProduct':
        return call(
          api().PATCH('/api/v1/venues/{venueId}/products/{productId}', {
            params: {
              path: { venueId, productId: item.product.id },
              header: { 'If-Match': ifMatch(item.product.version) },
            },
            body: { active: false },
          }),
        );
      case 'deleteGroup':
        return call(
          api().DELETE('/api/v1/venues/{venueId}/modifier-groups/{groupId}', {
            params: {
              path: { venueId, groupId: item.group.id },
              header: { 'If-Match': ifMatch(item.group.version) },
            },
          }),
        );
      case 'deleteModifier':
        return call(
          api().DELETE(
            '/api/v1/venues/{venueId}/modifier-groups/{groupId}/modifiers/{modifierId}',
            {
              params: {
                path: { venueId, groupId: item.group.id, modifierId: item.modifier.id },
                header: { 'If-Match': ifMatch(item.modifier.version) },
              },
            },
          ),
        );
    }
  };

  const run = async () => {
    if (pending === null) return;
    setBusy(true);
    setError(null);
    try {
      await request(pending);
      onDone();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'VERSION_CONFLICT') onConflict();
      else setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const texts = (() => {
    if (pending === null) return { title: '', body: '', confirm: '' };
    switch (pending.kind) {
      case 'deleteCategory':
        return {
          title: tm('deleteCategory', { name: pending.category.name.hr }),
          body: tm('deleteCategoryBody'),
          confirm: tc('delete'),
        };
      case 'deleteProduct':
        return {
          title: tm('deleteProduct', { name: pending.product.name.hr }),
          body: tm('deleteProductBody'),
          confirm: tc('delete'),
        };
      case 'hideProduct':
        return {
          title: tm('deactivateProduct', { name: pending.product.name.hr }),
          body: tm('deactivateBody'),
          confirm: tm('hide'),
        };
      case 'deleteGroup':
        return {
          title: tm('deleteGroup', { name: pending.group.name.hr }),
          body: tm('deleteGroupBody'),
          confirm: tc('delete'),
        };
      case 'deleteModifier':
        return {
          title: tm('deleteModifier', { name: pending.modifier.name.hr }),
          body: tm('deleteModifierBody'),
          confirm: tc('delete'),
        };
    }
  })();

  return (
    <ConfirmDialog
      open={pending !== null}
      title={texts.title}
      body={texts.body}
      confirmLabel={texts.confirm}
      busy={busy}
      error={error}
      onConfirm={() => void run()}
      onClose={close}
    />
  );
}

/**
 * The price, edited right in the list: Enter or leaving the field saves it
 * (If-Match, so a price someone changed meanwhile is not overwritten); Escape
 * puts it back.
 */
function PriceCell({
  product,
  viaPriceRoute,
  busy,
  onSaved,
  onFailed,
}: {
  readonly product: ProductView;
  /** The owner's narrow route (A-213): the price and nothing else. */
  readonly viaPriceRoute: boolean;
  readonly busy: boolean;
  readonly onSaved: () => void;
  readonly onFailed: (error: unknown) => void;
}) {
  const tm = useTranslations('admin.menu');
  const locale = toLocale(useLocale());
  const { venueId } = useAdmin();
  const [value, setValue] = useState(priceInput(product.priceGross, locale));
  const [saving, setSaving] = useState(false);
  // One save at a time: Enter and then leaving the field must not send twice.
  const inFlight = useRef(false);
  const [invalid, setInvalid] = useState(false);
  // The price and version as last known: from the list, or from our own save
  // (A-213: a second change made before the list reloads is compared with
  // the saved price and sent with the new version, not lost).
  const [known, setKnown] = useState({ price: product.priceGross, version: product.version });
  if (product.version > known.version) {
    // A newer version arrived (a reload): show its price.
    setKnown({ price: product.priceGross, version: product.version });
    setValue(priceInput(product.priceGross, locale));
  }

  const save = async () => {
    if (inFlight.current) return;
    const price = parsePrice(value);
    if (price === null) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (price === known.price) return;
    inFlight.current = true;
    setSaving(true);
    try {
      const params = {
        path: { venueId, productId: product.id },
        header: { 'If-Match': ifMatch(known.version) },
      };
      const saved = await call(
        viaPriceRoute
          ? api().PUT('/api/v1/venues/{venueId}/products/{productId}/price', {
              params,
              body: { priceGross: price },
            })
          : api().PATCH('/api/v1/venues/{venueId}/products/{productId}', {
              params,
              body: { priceGross: price },
            }),
      );
      setKnown({ price: saved.priceGross, version: saved.version });
      onSaved();
    } catch (error) {
      setValue(priceInput(known.price, locale));
      onFailed(error);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  const errorId = `price-error-${product.id}`;
  return (
    <span className="price-cell">
      <input
        className="tf-input price-cell__input"
        inputMode="decimal"
        aria-label={tm('priceLabel', { name: product.name.hr })}
        aria-invalid={invalid}
        aria-describedby={invalid ? errorId : undefined}
        value={value}
        // Not disabled while saving: that would take the focus away and save again.
        readOnly={busy || saving}
        aria-busy={saving}
        data-testid="price-input"
        onChange={(event) => {
          setValue(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void save();
          } else if (event.key === 'Escape') {
            setValue(priceInput(known.price, locale));
            setInvalid(false);
          }
        }}
        onBlur={() => void save()}
      />
      {invalid ? (
        <span id={errorId} className="price-cell__error" role="alert">
          {tm('priceInvalid')}
        </span>
      ) : null}
    </span>
  );
}
