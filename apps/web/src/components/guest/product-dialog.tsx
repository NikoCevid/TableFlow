'use client';

import { isSelectionValid } from '@tableflow/shared';
import { Badge, Button, Dialog, ProductImage } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import {
  API_ORIGIN,
  type GuestMenu,
  type GuestModifierGroup,
  type GuestProduct,
} from '../../lib/api.ts';
import { displayMoney } from '../../lib/format.ts';
import { EMPTY_CART } from '../../lib/guest/cart.ts';
import { priceCart } from '../../lib/guest/pricing.ts';
import { localized } from '../../lib/guest/text.ts';
import { useMenuLocale } from '../../lib/guest/use-locale.ts';
import { useTouchTap } from '../../lib/use-touch-tap.ts';
import { QuantityStepper } from './quantity-stepper.tsx';

type Choices = Readonly<Record<string, readonly string[]>>;

/**
 * Choosing quantity and modifiers of one product (Figma 08: a sheet over the
 * whole phone). The rules (min/max per group, what can be chosen) and the
 * price come from the shared rules the server uses; the server checks
 * everything again when the order is sent.
 */
export function ProductDialog({
  menu,
  product,
  onAdd,
  onClose,
}: {
  readonly menu: GuestMenu;
  readonly product: GuestProduct | null;
  readonly onAdd: (product: GuestProduct, modifierIds: readonly string[], quantity: number) => void;
  readonly onClose: () => void;
}) {
  const t = useTranslations('guest.product');
  const locale = useMenuLocale();
  const [quantity, setQuantity] = useState(1);
  const [choices, setChoices] = useState<Choices>({});

  const close = () => {
    setQuantity(1);
    setChoices({});
    onClose();
  };

  const groups = product?.modifierGroups ?? [];
  const chosen = (group: GuestModifierGroup) => choices[group.id] ?? [];
  const valid = groups.every((group) => isSelectionValid(group, chosen(group)));
  const modifierIds = groups.flatMap(chosen);
  const priced =
    product === null || !valid
      ? null
      : priceCart(menu, {
          ...EMPTY_CART,
          lines: [{ key: 'x', productId: product.id, modifierIds, quantity, note: '' }],
        });
  const total = priced?.ok === true ? priced.totalGross : null;
  const name = product === null ? '' : localized(product.name, locale);
  // One tap adds, even when the finger moves a little (A-213, 2).
  const addTap = useTouchTap(() => {
    if (product === null || total === null) return;
    onAdd(product, modifierIds, quantity);
    close();
  }, total === null);

  return (
    <Dialog
      open={product !== null}
      title={name}
      variant="sheet"
      closeLabel={t('close')}
      media={
        product === null ? undefined : (
          <ProductImage
            src={product.imagePath === null ? null : `${API_ORIGIN}${product.imagePath}`}
            name={name}
            size="wide"
          />
        )
      }
      onClose={close}
      actions={
        <>
          <span className="tf-field__label tf-visually-hidden" id="quantity-label">
            {t('quantity')}
          </span>
          <QuantityStepper value={quantity} labelledBy="quantity-label" onChange={setQuantity} />
          <Button className="product-sheet__add" disabled={total === null} {...addTap}>
            {total === null
              ? t('incomplete')
              : t('add', { total: displayMoney(total, menu.currency) })}
          </Button>
        </>
      }
    >
      {product === null ? null : (
        <div className="tf-stack product-sheet">
          <p className="product-sheet__price price">
            {displayMoney(product.priceGross, menu.currency)}
          </p>
          {product.description === null ? null : (
            <p className="muted">{localized(product.description, locale)}</p>
          )}
          {groups.map((group) => (
            <ChoiceGroup
              key={group.id}
              group={group}
              currency={menu.currency}
              selected={chosen(group)}
              onChange={(ids) => {
                setChoices((current) => ({ ...current, [group.id]: ids }));
              }}
            />
          ))}
        </div>
      )}
    </Dialog>
  );
}

function ChoiceGroup({
  group,
  currency,
  selected,
  onChange,
}: {
  readonly group: GuestModifierGroup;
  readonly currency: string;
  readonly selected: readonly string[];
  readonly onChange: (ids: readonly string[]) => void;
}) {
  const t = useTranslations('guest.product');
  const tm = useTranslations('guest.menu');
  const locale = useMenuLocale();
  const name = useId();
  const single = group.maxSelect === 1;
  const rule =
    group.minSelect === 1 && group.maxSelect === 1
      ? t('ruleOne')
      : group.minSelect === 0
        ? group.maxSelect === 1
          ? t('ruleOptional')
          : t('ruleOptionalMax', { max: group.maxSelect })
        : group.minSelect === group.maxSelect
          ? t('ruleExactly', { count: group.minSelect })
          : t('ruleRange', { min: group.minSelect, max: group.maxSelect });
  const full = selected.length >= group.maxSelect;

  const price = (delta: number) =>
    delta === 0 ? null : <span className="choice__price">+{displayMoney(delta, currency)}</span>;

  return (
    <fieldset className="choice-group">
      <legend className="choice-group__legend">
        <span className="choice-group__name">{localized(group.name, locale)}</span>{' '}
        <span className="choice-group__rule">({rule})</span>
      </legend>
      <div className="choice-group__options">
        {single && group.minSelect === 0 ? (
          <label className="choice">
            <input
              type="radio"
              name={name}
              checked={selected.length === 0}
              onChange={() => {
                onChange([]);
              }}
            />
            <span className="choice__name">{t('none')}</span>
          </label>
        ) : null}
        {group.modifiers.map((modifier) => {
          const checked = selected.includes(modifier.id);
          const label = (
            <>
              <span className="choice__name">{localized(modifier.name, locale)}</span>
              {modifier.available ? null : <Badge tone="warning">{tm('soldOut')}</Badge>}
              {price(modifier.priceDeltaGross)}
            </>
          );
          return single ? (
            <label key={modifier.id} className="choice">
              <input
                type="radio"
                name={name}
                checked={checked}
                disabled={!modifier.available}
                onChange={() => {
                  onChange([modifier.id]);
                }}
              />
              {label}
            </label>
          ) : (
            <label key={modifier.id} className="choice">
              <input
                type="checkbox"
                checked={checked}
                disabled={!modifier.available || (!checked && full)}
                onChange={(event) => {
                  onChange(
                    event.currentTarget.checked
                      ? [...selected, modifier.id]
                      : selected.filter((id) => id !== modifier.id),
                  );
                }}
              />
              {label}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
