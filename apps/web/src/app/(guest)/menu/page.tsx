'use client';

import { Alert, Badge, Button } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useErrorText } from '../../../components/error-text.tsx';
import { GuestShell } from '../../../components/guest/guest-shell.tsx';
import { ProductDialog } from '../../../components/guest/product-dialog.tsx';
import { API_ORIGIN, type GuestMenu, type GuestProduct } from '../../../lib/api.ts';
import { displayMoney } from '../../../lib/format.ts';
import { findProduct } from '../../../lib/guest/catalog.ts';
import { useGuest } from '../../../lib/guest/guest-context.tsx';
import { localized } from '../../../lib/guest/text.ts';
import { useMenuLocale } from '../../../lib/guest/use-locale.ts';
import { useGuestMenu } from '../../../lib/guest/use-guest-menu.ts';

export default function MenuPage() {
  return <GuestShell>{() => <MenuView />}</GuestShell>;
}

function MenuView() {
  const t = useTranslations('guest');
  const errorText = useErrorText();
  const { state, refresh } = useGuestMenu();
  if (state.status === 'loading') return <p role="status">{t('landing.opening')}</p>;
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

  if (menu.categories.length === 0) return <p>{t('menu.empty')}</p>;
  const stillOpen = open === null ? undefined : findProduct(menu, open.id);

  return (
    <>
      <h1 className="tf-visually-hidden">{t('menu.title')}</h1>
      <nav aria-label={t('menu.categories')} className="menu-categories">
        {menu.categories.map((category) => (
          <a key={category.id} className="guest-nav__link" href={`#c-${category.id}`}>
            {localized(category.name, locale)}
          </a>
        ))}
      </nav>
      <p role="status" className="tf-visually-hidden">
        {added === null
          ? ''
          : `${t('product.added', { name: added.name })} (${String(added.count)})`}
      </p>
      {added === null ? null : (
        <Alert tone="success" live="none" className="board-notice">
          {t('product.added', { name: added.name })}
        </Alert>
      )}
      {menu.categories.map((category) => (
        <section
          key={category.id}
          id={`c-${category.id}`}
          className="menu-section"
          aria-labelledby={`h-${category.id}`}
        >
          <h2 id={`h-${category.id}`}>{localized(category.name, locale)}</h2>
          <ul className="product-list">
            {category.products.map((product) => {
              const name = localized(product.name, locale);
              return (
                <li key={product.id} className="tf-card product-card" data-testid="product">
                  <div>
                    <h3>{name}</h3>
                    {product.description === null ? null : (
                      <p className="muted">{localized(product.description, locale)}</p>
                    )}
                    <p className="price">{displayMoney(product.priceGross, menu.currency)}</p>
                  </div>
                  <div className="product-card__side">
                    {product.imagePath === null ? null : (
                      <img src={`${API_ORIGIN}${product.imagePath}`} alt="" loading="lazy" />
                    )}
                    {product.available ? (
                      <Button
                        aria-label={`${t('menu.choose')}: ${name}`}
                        onClick={() => {
                          setAdded(null);
                          setOpen(product);
                        }}
                      >
                        {t('menu.choose')}
                      </Button>
                    ) : (
                      <Badge tone="warning">{t('menu.soldOut')}</Badge>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      <ProductDialog
        menu={menu}
        // Sold out while the guest was choosing: the live product says so, and it closes.
        product={stillOpen?.available === true ? stillOpen : null}
        onAdd={add}
        onClose={() => {
          setOpen(null);
        }}
      />
    </>
  );
}
