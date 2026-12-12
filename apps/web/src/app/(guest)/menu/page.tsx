'use client';

import { Alert, Button, Icon, Toast } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useErrorText } from '../../../components/error-text.tsx';
import { GuestDock, guestScroller } from '../../../components/guest/guest-frame.tsx';
import { GuestShell } from '../../../components/guest/guest-shell.tsx';
import { GUEST_ROUTES } from '../../../components/guest/routes.ts';
import { Opening } from '../../../components/guest/opening.tsx';
import { MenuItem, type MenuItemActions } from '../../../components/guest/menu-item.tsx';
import { ProductDialog } from '../../../components/guest/product-dialog.tsx';
import type { GuestMenu, GuestProduct } from '../../../lib/api.ts';
import { useFormat } from '../../../lib/use-format.ts';
import { itemCount } from '../../../lib/guest/cart.ts';
import { findProduct } from '../../../lib/guest/catalog.ts';
import { countInCart, describeChoice, lineToDecrease } from '../../../lib/guest/choices.ts';
import { useGuest } from '../../../lib/guest/guest-context.tsx';
import { priceCart } from '../../../lib/guest/pricing.ts';
import { searchMenu } from '../../../lib/guest/search.ts';
import { localized } from '../../../lib/guest/text.ts';
import { useMenuLocale } from '../../../lib/guest/use-locale.ts';
import { useGuestMenu } from '../../../lib/guest/use-guest-menu.ts';

/** Invisible; makes a repeated toast a new one for screen readers. */
const NO_BREAK_SPACE = String.fromCharCode(0xa0);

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
  const { cart, dispatch } = useGuest();
  const [sheet, setSheet] = useState<GuestProduct | null>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ readonly text: string; readonly count: number } | null>(
    null,
  );
  // A-215: the one drink whose options are open under it on the list.
  const [openId, setOpenId] = useState<string | null>(null);
  // Where the touched drink lay when its options opened (it stays there).
  const anchor = useRef<{ readonly id: string; readonly top: number } | null>(null);
  // Where the focus goes once the list has changed: the options, or back to "+".
  const focusTo = useRef<{ readonly id: string; readonly to: 'options' | 'add' } | null>(null);
  const addButtons = useRef(new Map<string, HTMLButtonElement>());

  const announce = (text: string) => {
    // The count makes a second identical message a new announcement.
    setNotice((current) => ({
      text,
      count: current?.text === text ? current.count + 1 : 1,
    }));
  };
  const add = (
    product: GuestProduct,
    modifierIds: readonly string[],
    quantity: number,
    note = '',
  ) => {
    dispatch({ type: 'add', productId: product.id, modifierIds, quantity, note });
    announce(t('product.added', { name: describeChoice(product, modifierIds, locale) }));
  };

  const actions: MenuItemActions = {
    addOne: (product) => {
      add(product, [], 1);
    },
    removeOne: (product) => {
      const line = lineToDecrease(cart, product.id);
      if (line === undefined) return;
      dispatch({ type: 'setQuantity', key: line.key, quantity: line.quantity - 1 });
      if (line.quantity <= 1) focusTo.current = { id: product.id, to: 'add' };
    },
    toggle: (product, row) => {
      setNotice(null);
      if (openId === product.id) {
        focusTo.current = { id: product.id, to: 'add' };
        setOpenId(null);
        return;
      }
      anchor.current = { id: product.id, top: row.getBoundingClientRect().top };
      focusTo.current = { id: product.id, to: 'options' };
      setOpenId(product.id);
    },
    addChoice: (product, modifierIds) => {
      add(product, modifierIds, 1);
      focusTo.current = { id: product.id, to: 'add' };
      setOpenId(null);
    },
    details: (product) => {
      setNotice(null);
      setOpenId(null);
      setSheet(product);
    },
  };

  // The drink stays under the finger; then "Dodaj" comes up above the basket bar.
  useLayoutEffect(() => {
    const held = anchor.current;
    anchor.current = null;
    const top = held?.id === openId ? held.top : null;
    if (openId === null || top === null) return;
    const row = document.querySelector<HTMLElement>(`[data-product-id="${openId}"]`);
    if (row === null) return;
    const scroller = guestScroller();
    const moved = row.getBoundingClientRect().top - top;
    if (Math.abs(moved) >= 1) scroller.scrollBy({ top: moved, behavior: 'instant' });
    const button = row.querySelector<HTMLElement>('.menu-options__add');
    if (button === null) return;
    // The dock (the basket bar) is under the box: its bottom edge is the limit.
    const limit = Math.min(window.innerHeight, scroller.getBoundingClientRect().bottom) - 12;
    const below = button.getBoundingClientRect().bottom - limit;
    if (below > 0) {
      const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      scroller.scrollBy({ top: below, behavior: still ? 'instant' : 'smooth' });
    }
  }, [openId]);

  // The focus follows: to the first option that can be chosen, or back to "+".
  useEffect(() => {
    const target = focusTo.current;
    if (target === null) return;
    focusTo.current = null;
    if (target.to === 'add') {
      addButtons.current.get(target.id)?.focus({ preventScroll: true });
      return;
    }
    document
      .querySelector<HTMLInputElement>(
        `[data-product-id="${target.id}"] .menu-options input:not(:disabled)`,
      )
      ?.focus({ preventScroll: true });
  });

  // Sold out (or gone) while its options were open: they close, and the guest
  // is told (set while rendering: the live menu is what changed).
  const openProduct = openId === null ? undefined : findProduct(menu, openId);
  if (openId !== null && openProduct?.available !== true) {
    setOpenId(null);
    setNotice({
      text: t('menu.soldOutWhileOpen', {
        name: openProduct === undefined ? '' : localized(openProduct.name, locale),
      }),
      count: 1,
    });
  }

  // Gone after 2 s (a longer message stays longer); the next one is announced again.
  useEffect(() => {
    if (notice === null) return;
    const timer = setTimeout(
      () => {
        setNotice(null);
      },
      notice.text.length > 40 ? 4000 : 2000,
    );
    return () => {
      clearTimeout(timer);
    };
  }, [notice]);

  const stillOpen = sheet === null ? undefined : findProduct(menu, sheet.id);
  const searching = query.trim() !== '';
  const hits = searching ? searchMenu(menu, query, locale) : [];
  const item = (product: GuestProduct) => (
    <MenuItem
      key={product.id}
      product={product}
      menu={menu}
      count={countInCart(cart, product.id)}
      expanded={openId === product.id}
      addRef={(element) => {
        if (element === null) addButtons.current.delete(product.id);
        else addButtons.current.set(product.id, element);
      }}
      actions={actions}
    />
  );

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
            <ul className="product-list">{hits.map((hit) => item(hit.product))}</ul>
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
              <ul className="product-list">{c.products.map(item)}</ul>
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
          setSheet(null);
        }}
      />
      {/* A-223, 1: under the list, never over it (guest-frame.tsx). */}
      <GuestDock>
        <Toast
          className="guest-toast"
          // The same message again (a second Coca-Cola) differs by an invisible
          // no-break space, so it is read out again; the visible text stays
          // the same (a count here read like the basket's and was not).
          message={
            notice === null ? null : `${notice.text}${notice.count % 2 === 0 ? NO_BREAK_SPACE : ''}`
          }
        />
        <BasketBar menu={menu} />
      </GuestDock>
    </>
  );
}

/** "Košarica · 2 · 5,80 €", at the bottom of the screen while the basket holds something. */
function BasketBar({ menu }: { readonly menu: GuestMenu }) {
  const { displayMoney } = useFormat();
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
