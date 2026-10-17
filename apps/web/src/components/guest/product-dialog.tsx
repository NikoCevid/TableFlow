'use client';

import { isSelectionValid } from '@tableflow/shared';
import { Button, Dialog } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useId, useState } from 'react';
import type { GuestMenu, GuestModifierGroup, GuestProduct } from '../../lib/api.ts';
import { displayMoney } from '../../lib/format.ts';
import { EMPTY_CART } from '../../lib/guest/cart.ts';
import { priceCart } from '../../lib/guest/pricing.ts';
import { localized } from '../../lib/guest/text.ts';
import { useMenuLocale } from '../../lib/guest/use-locale.ts';
import { QuantityStepper } from './quantity-stepper.tsx';

type Choices = Readonly<Record<string, readonly string[]>>;

/**
 * Choosing quantity and modifiers of one product. The rules (min/max per
 * group, what can be chosen) and the price come from the shared rules the
 * server uses; the server checks everything again when the order is sent.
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
          lines: [{ key: 'x', productId: product.id, modifierIds, quantity }],
        });
  const total = priced?.ok === true ? priced.totalGross : null;

  return (
    <Dialog
      open={product !== null}
      title={product === null ? '' : localized(product.name, locale)}
      onClose={close}
      actions={
        <>
          <Button variant="secondary" onClick={close}>
            {t('cancel')}
          </Button>
          <Button
            disabled={total === null}
            onClick={() => {
              if (product === null || total === null) return;
              onAdd(product, modifierIds, quantity);
              close();
            }}
          >
            {total === null
              ? t('incomplete')
              : t('add', { total: displayMoney(total, menu.currency) })}
          </Button>
        </>
      }
    >
      {product === null ? null : (
        <div className="tf-stack">
          {product.description === null ? null : <p>{localized(product.description, locale)}</p>}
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
          <div className="tf-field">
            <span className="tf-field__label" id="quantity-label">
              {t('quantity')}
            </span>
            <QuantityStepper value={quantity} labelledBy="quantity-label" onChange={setQuantity} />
          </div>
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
    group.minSelect === group.maxSelect
      ? t('ruleExactly', { count: group.minSelect })
      : group.minSelect === 0
        ? t('ruleUpTo', { max: group.maxSelect })
        : t('ruleRange', { min: group.minSelect, max: group.maxSelect });
  const full = selected.length >= group.maxSelect;

  const price = (delta: number) =>
    delta === 0 ? null : <span className="choice__price">+{displayMoney(delta, currency)}</span>;

  return (
    <fieldset className="choice-group">
      <legend>
        {localized(group.name, locale)} <span className="muted">({rule})</span>
      </legend>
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
          {t('none')}
        </label>
      ) : null}
      {group.modifiers.map((modifier) => {
        const checked = selected.includes(modifier.id);
        const label = (
          <>
            {localized(modifier.name, locale)}
            {modifier.available ? null : <span className="muted"> ({tm('soldOut')})</span>}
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
    </fieldset>
  );
}
