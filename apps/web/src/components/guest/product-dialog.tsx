'use client';

import { Button, Dialog, ProductImage, TextAreaField } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { API_ORIGIN, type GuestMenu, type GuestProduct } from '../../lib/api.ts';
import { useFormat } from '../../lib/use-format.ts';
import { NOTE_MAX } from '../../lib/guest/cart.ts';
import { iconOf } from '../../lib/guest/catalog.ts';
import { type Choices, choiceTotal, chosenIds, currentChoices } from '../../lib/guest/choices.ts';
import { localized } from '../../lib/guest/text.ts';
import { useMenuLocale } from '../../lib/guest/use-locale.ts';
import { useTouchTap } from '../../lib/use-touch-tap.ts';
import { BasePrice } from './base-price.tsx';
import { ChoiceGroup } from './choice-group.tsx';
import { QuantityStepper } from './quantity-stepper.tsx';

/**
 * Choosing quantity, modifiers and a note of one product (Figma 08: a sheet
 * over the whole phone), opened from the product's name or picture; "+" on
 * the list adds without it (A-215). The rules (min/max per group, what can be chosen) and the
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
  readonly onAdd: (
    product: GuestProduct,
    modifierIds: readonly string[],
    quantity: number,
    note: string,
  ) => void;
  readonly onClose: () => void;
}) {
  const { displayMoney } = useFormat();
  const t = useTranslations('guest.product');
  const locale = useMenuLocale();
  const [quantity, setQuantity] = useState(1);
  const [picked, setChoices] = useState<Choices>({});
  const [note, setNote] = useState('');

  const close = () => {
    setQuantity(1);
    setChoices({});
    setNote('');
    onClose();
  };

  const groups = product?.modifierGroups ?? [];
  // What went sold out since it was ticked is no longer chosen (A-214, A-215).
  const choices = product === null ? picked : currentChoices(product, picked);
  const modifierIds = product === null ? [] : chosenIds(product, choices);
  const total = product === null ? null : choiceTotal(menu, product, choices, quantity);
  const name = product === null ? '' : localized(product.name, locale);
  // One tap adds, even when the finger moves a little (A-213, 2).
  const addTap = useTouchTap(() => {
    if (product === null || total === null) return;
    onAdd(product, modifierIds, quantity, note);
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
            icon={iconOf(menu, product)}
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
          <p className="product-sheet__price">
            <span className="price">{displayMoney(product.priceGross, menu.currency)}</span>
            <BasePrice product={product} currency={menu.currency} />
          </p>
          {product.description === null ? null : (
            <p className="muted">{localized(product.description, locale)}</p>
          )}
          {groups.map((group) => (
            <ChoiceGroup
              key={group.id}
              group={group}
              currency={menu.currency}
              selected={choices[group.id] ?? []}
              onChange={(ids) => {
                setChoices((current) => ({ ...current, [group.id]: ids }));
              }}
            />
          ))}
          <TextAreaField
            label={t('note', { name })}
            hint={t('noteHint', { count: note.length, max: NOTE_MAX })}
            value={note}
            maxLength={NOTE_MAX}
            rows={2}
            data-testid="sheet-note"
            onChange={(event) => {
              setNote(event.currentTarget.value);
            }}
          />
        </div>
      )}
    </Dialog>
  );
}
