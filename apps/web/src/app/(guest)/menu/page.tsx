'use client';

import { Alert, Badge, Button, Icon, ProductImage, Toast } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { useErrorText } from '../../../components/error-text.tsx';
import { GUEST_ROUTES, GuestShell } from '../../../components/guest/guest-shell.tsx';
import { Opening } from '../../../components/guest/opening.tsx';
import { ProductDialog } from '../../../components/guest/product-dialog.tsx';
import { API_ORIGIN, type GuestMenu, type GuestProduct } from '../../../lib/api.ts';
import { displayMoney } from '../../../lib/format.ts';
import { itemCount } from '../../../lib/guest/cart.ts';
import { findProduct } from '../../../lib/guest/catalog.ts';
import { useGuest } from '../../../lib/guest/guest-context.tsx';
import { priceCart } from '../../../lib/guest/pricing.ts';
import { searchMenu } from '../../../lib/guest/search.ts';
import { localized } from '../../../lib/guest/text.ts';
import { useMenuLocale } from '../../../lib/guest/use-locale.ts';
import { useGuestMenu } from '../../../lib/guest/use-guest-menu.ts';

/** The menu (Figma 06) and its search (07), with the basket bar while something is in it. */
export default function MenuPage() {
  return <GuestShell home>{() => <MenuView />}</GuestShell>;
}

function MenuView() {
  const t = useTranslations('guest');
  const errorText = useErrorText();
  const { state, refresh } = useGuestMenu();
  if (state.status === 'loading') return <Opening onRetry={refresh} />;
  if (state.status === 'error') {
    return (
      <div className="tf-stack">
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
        <div>
          <Button onClick={refresh}>{t('landing.retry')}</Button>
        </div>
      </div>
    );
  }
  return <MenuList menu={state.menu} />;
}

function MenuList({ menu }: { readonly menu: GuestMenu }) {
  const t = useTranslations('guest');
  const locale = useMenuLocale();
  const { dispatch } = useGuest();
  const [open, setOpen] = useState<GuestProduct | null>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string | null>(null);
  const [added, setAdded] = useState<{ readonly name: string; readonly count: number } | null>(
    null,
  );

  const add = (product: GuestProduct, modifierIds: readonly string[], quantity: number) => {
    dispatch({ type: 'add', productId: product.id, modifierIds, quantity });
    // The count makes a second identical add a new announcement.
    setAdded((current) => ({
      name: localized(product.name, locale),
      count: (current?.count ?? 0) + 1,
    }));
  };
  const choose = (product: GuestProduct) => {
    setAdded(null);
    setOpen(product);
  };

  // Gone after 2 s; the next add (even of the same thing) is announced again.
  useEffect(() => {
    if (added === null) return;
    const timer = setTimeout(() => {
      setAdded(null);
    }, 2000);
    return () => {
      clearTimeout(timer);
    };
  }, [added]);

  const stillOpen = open === null ? undefined : findProduct(menu, open.id);
  const searching = query.trim() !== '';
  const hits = searching ? searchMenu(menu, query, locale) : [];

  return (
    <>
      <div className="guest-hero">
        <p className="tf-eyebrow guest-hero__eyebrow">{t('menu.eyebrow')}</p>
        <h1 className="tf-display guest-hero__title">{t('menu.greeting')}</h1>
        <p className="muted">{t('menu.intro')}</p>
      </div>
      <div role="search" className="guest-search">
        <label className="tf-visually-hidden" htmlFor="menu-search">
          {t('menu.searchLabel')}
        </label>
        <span className="guest-search__icon" aria-hidden="true">
          <Icon name="search" />
        </span>
        <input
          id="menu-search"
          className="tf-input guest-search__input"
          type="search"
          enterKeyHint="search"
          autoComplete="off"
          placeholder={t('menu.searchPlaceholder')}
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
          }}
        />
        {searching ? (
          <button
            type="button"
            className="guest-search__clear"
            aria-label={t('menu.clearSearch')}
            onClick={() => {
              setQuery('');
            }}
          >
            <Icon name="close" />
          </button>
        ) : null}
      </div>
      {menu.categories.length === 0 ? (
        <p>{t('menu.empty')}</p>
      ) : searching ? (
        <section aria-labelledby="results-title" className="menu-section">
          <h2 id="results-title" className="tf-display guest-section-title">
            {t('menu.resultsTitle')}
          </h2>
          <p className="muted" role="status" data-testid="search-count">
            {t('menu.results', { count: hits.length, query: query.trim() })}
          </p>
          {hits.length === 0 ? (
            <div className="guest-no-results tf-card tf-card--sand">
              <p>
                <strong>{t('menu.noResults', { query: query.trim() })}</strong>
              </p>
              <p className="muted">{t('menu.noResultsHint')}</p>
              <Button
                variant="secondary"
                onClick={() => {
                  setQuery('');
                }}
              >
                {t('menu.clearSearch')}
              </Button>
            </div>
          ) : (
            <ul className="product-list">
              {hits.map((hit) => (
                <ProductCard
                  key={hit.product.id}
                  product={hit.product}
                  currency={menu.currency}
                  onChoose={choose}
                />
              ))}
            </ul>
          )}
        </section>
      ) : (
        <>
          <nav aria-label={t('menu.categories')} className="menu-categories">
            {menu.categories.map((c, index) => (
              <a
                key={c.id}
                className="tf-chip"
                href={`#c-${c.id}`}
                aria-current={(category ?? menu.categories[0]?.id) === c.id ? 'true' : undefined}
                onClick={() => {
                  setCategory(c.id);
                }}
                data-index={index}
              >
                {localized(c.name, locale)}
              </a>
            ))}
          </nav>
          {menu.categories.map((c) => (
            <section
              key={c.id}
              id={`c-${c.id}`}
              className="menu-section"
              aria-labelledby={`h-${c.id}`}
            >
              <h2 id={`h-${c.id}`} className="tf-display guest-section-title">
                {localized(c.name, locale)}
              </h2>
              <ul className="product-list">
                {c.products.map((product) => (
                  <ProductCard
                    key={product.id}
                    product={product}
                    currency={menu.currency}
                    onChoose={choose}
                  />
                ))}
              </ul>
            </section>
          ))}
        </>
      )}
      <ProductDialog
        menu={menu}
        // Sold out while the guest was choosing: the live product says so, and it closes.
        product={stillOpen?.available === true ? stillOpen : null}
        onAdd={add}
        onClose={() => {
          setOpen(null);
        }}
      />
      <BasketBar menu={menu} />
      <Toast
        className="guest-toast"
        message={
          added === null
            ? null
            : added.count > 1
              ? `${t('product.added', { name: added.name })} (${String(added.count)})`
              : t('product.added', { name: added.name })
        }
      />
    </>
  );
}

function ProductCard({
  product,
  currency,
  onChoose,
}: {
  readonly product: GuestProduct;
  readonly currency: string;
  readonly onChoose: (product: GuestProduct) => void;
}) {
  const t = useTranslations('guest.menu');
  const locale = useMenuLocale();
  const name = localized(product.name, locale);
  return (
    <li
      className={`product-card${product.available ? '' : ' product-card--sold-out'}`}
      data-testid="product"
    >
      <ProductImage
        src={product.imagePath === null ? null : `${API_ORIGIN}${product.imagePath}`}
        name={name}
      />
      <div className="product-card__text">
        <h3>{name}</h3>
        {product.description === null ? null : (
          <p className="muted product-card__description">
            {localized(product.description, locale)}
          </p>
        )}
        <p className="product-card__price">
          <span className="price">{displayMoney(product.priceGross, currency)}</span>
          {product.available ? null : <Badge tone="warning">{t('soldOut')}</Badge>}
        </p>
      </div>
      <Button
        variant="secondary"
        className="tf-button--round product-card__add"
        aria-label={t('add', { name })}
        title={t('add', { name })}
        disabled={!product.available}
        onClick={() => {
          onChoose(product);
        }}
      >
        <Icon name="plus" />
      </Button>
    </li>
  );
}

/** "Košarica · 2 · 5,80 €", at the bottom of the screen while the basket holds something. */
function BasketBar({ menu }: { readonly menu: GuestMenu }) {
  const t = useTranslations('guest.nav');
  const { cart } = useGuest();
  const count = itemCount(cart);
  if (count === 0) return null;
  const priced = priceCart(menu, cart);
  const total = priced.ok ? displayMoney(priced.totalGross, menu.currency) : '—';
  return (
    <div className="guest-basket-bar">
      <Link
        href={GUEST_ROUTES.cart}
        className="guest-basket-bar__link"
        aria-label={t('cartBar', { count, total })}
      >
        <span className="guest-basket-bar__count" aria-hidden="true">
          {count}
        </span>
        <span className="guest-basket-bar__label" aria-hidden="true">
          {t('cartBarLabel')}
        </span>
        <span className="guest-basket-bar__total" aria-hidden="true">
          {total}
        </span>
      </Link>
    </div>
  );
}
