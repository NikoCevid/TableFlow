'use client';

import { ORDER_LIMITS } from '@tableflow/shared';
import { Badge, Icon, ProductImage } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { type ReactNode, type Ref, useId, useState } from 'react';
import { API_ORIGIN, type GuestMenu, type GuestProduct } from '../../lib/api.ts';
import { useFormat } from '../../lib/use-format.ts';
import { iconOf } from '../../lib/guest/catalog.ts';
import {
  type Choices,
  addsDirectly,
  choiceTotal,
  chosenIds,
  currentChoices,
  defaultChoices,
  invalidGroups,
} from '../../lib/guest/choices.ts';
import { localized } from '../../lib/guest/text.ts';
import { useMenuLocale } from '../../lib/guest/use-locale.ts';
import { useTouchTap } from '../../lib/use-touch-tap.ts';
import { BasePrice } from './base-price.tsx';
import { ChoiceGroup } from './choice-group.tsx';

/**
 * A button a finger presses once (A-213, A-215): it acts on the touch's
 * end and cancels the click the browser would send after it, so the button
 * that takes its place ("+" becoming "− 1 +", "Dodaj" closing) is not
 * pressed by that echo. `touch-action: manipulation` (its class) keeps a
 * quick second tap a tap, not a zoom, and lets a scroll start on it.
 */
function TapButton({
  onTap,
  disabled = false,
  buttonRef,
  variant = 'primary',
  className,
  children,
  ...rest
}: {
  readonly onTap: () => void;
  readonly disabled?: boolean;
  readonly buttonRef?: Ref<HTMLButtonElement>;
  readonly children: ReactNode;
  readonly className?: string;
  readonly variant?: 'primary' | 'secondary';
  readonly 'aria-label'?: string;
  readonly 'aria-expanded'?: boolean;
  readonly 'aria-controls'?: string;
  readonly title?: string;
  readonly 'data-testid'?: string;
}) {
  const tap = useTouchTap(onTap, disabled);
  return (
    <button
      ref={buttonRef}
      type="button"
      className={`tf-button tf-button--${variant} menu-tap ${className ?? ''}`}
      disabled={disabled}
      {...rest}
      {...tap}
    >
      {children}
    </button>
  );
}

export interface MenuItemActions {
  /** "+" on a drink that asks nothing: one more of it, at once. */
  readonly addOne: (product: GuestProduct) => void;
  /** "−" on such a drink: one less (the last one takes the line away). */
  readonly removeOne: (product: GuestProduct) => void;
  /** "+" on a drink with options: open (or, as "×", close) them under it. */
  readonly toggle: (product: GuestProduct, row: HTMLElement) => void;
  /** "Dodaj" under the options. */
  readonly addChoice: (product: GuestProduct, modifierIds: readonly string[]) => void;
  /** The name or the picture: the product sheet, with quantity and a note. */
  readonly details: (product: GuestProduct) => void;
}

/**
 * One drink on the menu (A-215). Without options: "+" adds one, then shows
 * "− N +" (N of it in the basket). With options: "+" opens them right under
 * the drink, and turns into "×"; the count in the basket shows beside the
 * price ("U košarici: 2", over every choice of it). Sold out: "+" is off.
 */
export function MenuItem({
  product,
  menu,
  count,
  expanded,
  addRef,
  actions,
}: {
  readonly product: GuestProduct;
  readonly menu: GuestMenu;
  /** How many of the product the basket holds, over all its lines. */
  readonly count: number;
  readonly expanded: boolean;
  /** The "+" (or the stepper's "+"), so the focus can come back to it. */
  readonly addRef: Ref<HTMLButtonElement>;
  readonly actions: MenuItemActions;
}) {
  const { displayMoney } = useFormat();
  const t = useTranslations('guest.menu');
  const locale = useMenuLocale();
  const name = localized(product.name, locale);
  const optionsId = useId();
  const direct = addsDirectly(product);
  const stepper = direct && product.available && count > 0;

  const control = stepper ? (
    <div className="menu-stepper" role="group" aria-label={t('quantityOf', { name })}>
      <TapButton
        variant="secondary"
        className="menu-stepper__button"
        aria-label={t('less', { name })}
        data-testid="menu-less"
        onTap={() => {
          actions.removeOne(product);
        }}
      >
        <Icon name="minus" />
      </TapButton>
      <output className="menu-stepper__count" aria-live="polite" data-testid="menu-count">
        {count}
      </output>
      <TapButton
        variant="secondary"
        className="menu-stepper__button"
        aria-label={t('more', { name })}
        data-testid="menu-more"
        buttonRef={addRef}
        disabled={count >= ORDER_LIMITS.maxQuantity}
        onTap={() => {
          actions.addOne(product);
        }}
      >
        <Icon name="plus" />
      </TapButton>
    </div>
  ) : (
    <TapButton
      variant={expanded ? 'primary' : 'secondary'}
      className="tf-button--round product-card__add"
      aria-label={t('add', { name })}
      aria-expanded={direct ? undefined : expanded}
      aria-controls={direct || !expanded ? undefined : optionsId}
      title={expanded ? t('closeOptions') : t('add', { name })}
      buttonRef={addRef}
      disabled={!product.available}
      onTap={() => {
        if (direct) {
          actions.addOne(product);
          return;
        }
        const row = document.querySelector<HTMLElement>(`[data-product-id="${product.id}"]`);
        if (row !== null) actions.toggle(product, row);
      }}
    >
      <Icon name={expanded ? 'close' : 'plus'} />
    </TapButton>
  );

  return (
    <li
      className={[
        'product-card',
        product.available ? '' : 'product-card--sold-out',
        expanded ? 'product-card--open' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-testid="product"
      data-product-id={product.id}
    >
      <button
        type="button"
        className="product-card__picture"
        tabIndex={-1}
        aria-hidden="true"
        disabled={!product.available}
        onClick={() => {
          actions.details(product);
        }}
      >
        <ProductImage
          src={product.imagePath === null ? null : `${API_ORIGIN}${product.imagePath}`}
          icon={iconOf(menu, product)}
        />
      </button>
      <div className="product-card__text">
        <h3>
          {product.available ? (
            <button
              type="button"
              className="product-card__name"
              aria-haspopup="dialog"
              title={t('openDetails', { name })}
              data-testid="product-name"
              onClick={() => {
                actions.details(product);
              }}
            >
              {name}
            </button>
          ) : (
            name
          )}
        </h3>
        {product.description === null ? null : (
          <p className="muted product-card__description">
            {localized(product.description, locale)}
          </p>
        )}
        <p className="product-card__price">
          <span className="price">{displayMoney(product.priceGross, menu.currency)}</span>
          {product.available ? null : <Badge tone="warning">{t('soldOut')}</Badge>}
          {!direct && count > 0 ? (
            <Badge tone="accent">
              <span data-testid="menu-in-cart">{t('inCart', { count })}</span>
            </Badge>
          ) : null}
          <BasePrice product={product} currency={menu.currency} />
        </p>
      </div>
      <div className="product-card__control">{control}</div>
      {expanded && !direct && product.available ? (
        <InlineOptions
          id={optionsId}
          product={product}
          menu={menu}
          onAdd={(modifierIds) => {
            actions.addChoice(product, modifierIds);
          }}
          onClose={(row) => {
            actions.toggle(product, row);
          }}
        />
      ) : null}
    </li>
  );
}

/**
 * The options of one drink, under it on the list (A-215): its groups with
 * the server's rules, and "Dodaj · iznos" priced live. "Dodaj" is always
 * there; pressed while a required group has no answer, it says so at that
 * group and moves the focus there instead of adding.
 */
function InlineOptions({
  id,
  product,
  menu,
  onAdd,
  onClose,
}: {
  readonly id: string;
  readonly product: GuestProduct;
  readonly menu: GuestMenu;
  readonly onAdd: (modifierIds: readonly string[]) => void;
  readonly onClose: (row: HTMLElement) => void;
}) {
  const { displayMoney } = useFormat();
  const t = useTranslations('guest');
  const locale = useMenuLocale();
  const name = localized(product.name, locale);
  const [picked, setPicked] = useState<Choices>(() => defaultChoices(product.modifierGroups));
  const [checked, setChecked] = useState(false);
  // The live menu decides: a price or an option that changed shows at once.
  const choices = currentChoices(product, picked);
  const invalid = invalidGroups(product, choices);
  const total = choiceTotal(menu, product, choices);
  // Until a required group is answered, the drink's own price.
  const amount = displayMoney(total ?? product.priceGross, menu.currency);

  const message = (groupId: string) => {
    if (!checked || !invalid.includes(groupId)) return null;
    const group = product.modifierGroups.find((entry) => entry.id === groupId);
    if (group === undefined) return null;
    const chosen = (choices[group.id] ?? []).length;
    if (chosen > group.maxSelect) return t('menu.requiredMax', { max: group.maxSelect });
    return group.minSelect === 1
      ? t('menu.requiredOne')
      : t('menu.requiredMin', { min: group.minSelect });
  };

  const add = () => {
    if (invalid.length > 0 || total === null) {
      setChecked(true);
      // The first group that needs an answer takes the focus (and is read out).
      const first = invalid[0];
      requestAnimationFrame(() => {
        document
          .querySelector<HTMLInputElement>(`[data-group-id="${first ?? ''}"] input:not(:disabled)`)
          ?.focus();
      });
      return;
    }
    onAdd(chosenIds(product, choices));
  };

  return (
    <section
      id={id}
      className="menu-options"
      aria-label={t('menu.options', { name })}
      data-testid="menu-options"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        const row = event.currentTarget.closest<HTMLElement>('[data-product-id]');
        if (row !== null) onClose(row);
      }}
    >
      {product.modifierGroups.map((group) => (
        <div key={group.id} data-group-id={group.id}>
          <ChoiceGroup
            group={group}
            currency={menu.currency}
            selected={choices[group.id] ?? []}
            error={message(group.id)}
            testId="menu-group"
            onChange={(ids) => {
              setPicked((current) => ({ ...current, [group.id]: ids }));
            }}
          />
        </div>
      ))}
      <TapButton
        className="menu-options__add"
        data-testid="menu-options-add"
        data-keep-above-dock=""
        onTap={add}
      >
        {t('product.add', { total: amount })}
      </TapButton>
    </section>
  );
}
