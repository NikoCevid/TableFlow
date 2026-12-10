'use client';

import { Badge, Icon } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useId } from 'react';
import type { GuestModifierGroup } from '../../lib/api.ts';
import { isSingleChoice, toggleChoice } from '../../lib/guest/choices.ts';
import { useFormat } from '../../lib/use-format.ts';
import { localized } from '../../lib/guest/text.ts';
import { useMenuLocale } from '../../lib/guest/use-locale.ts';

/**
 * One modifier group as a radio group (one answer) or a set of checkboxes
 * (several), titled by its legend: in the product sheet and under a drink
 * on the list (A-215). A chosen option shows a tick and a border, not only a
 * colour. `error` is the message for a group that still needs an answer; it
 * is tied to the group and read out when it appears.
 */
export function ChoiceGroup({
  group,
  currency,
  selected,
  onChange,
  error,
  testId,
}: {
  readonly group: GuestModifierGroup;
  readonly currency: string;
  readonly selected: readonly string[];
  readonly onChange: (ids: readonly string[]) => void;
  readonly error?: string | null;
  readonly testId?: string;
}) {
  const { displayMoney } = useFormat();
  const t = useTranslations('guest.product');
  const tm = useTranslations('guest.menu');
  const locale = useMenuLocale();
  const name = useId();
  const errorId = useId();
  const single = isSingleChoice(group);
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
  const showNone = single && group.minSelect === 0;
  const hasError = error !== undefined && error !== null;

  const price = (delta: number) =>
    delta === 0 ? null : <span className="choice__price">+{displayMoney(delta, currency)}</span>;
  const mark = (
    <span className="choice__mark" aria-hidden="true">
      <Icon name="check" size={16} />
    </span>
  );

  return (
    <fieldset
      className={`choice-group${hasError ? ' choice-group--error' : ''}`}
      aria-describedby={hasError ? errorId : undefined}
      data-testid={testId}
    >
      <legend className="choice-group__legend">
        <span className="choice-group__name">{localized(group.name, locale)}</span>{' '}
        <span className="choice-group__rule">({rule})</span>
      </legend>
      {hasError ? (
        <p id={errorId} className="choice-group__error" role="alert">
          <Icon name="error" size={16} />
          {error}
        </p>
      ) : null}
      <div className={`choice-group__options${single ? '' : ' choice-group__options--many'}`}>
        {showNone ? (
          <label className="choice">
            <input
              type="radio"
              name={name}
              checked={selected.length === 0}
              onChange={() => {
                onChange([]);
              }}
            />
            {mark}
            <span className="choice__name">{t('none')}</span>
          </label>
        ) : null}
        {group.modifiers.map((modifier) => {
          const checked = selected.includes(modifier.id);
          return (
            <label key={modifier.id} className="choice">
              <input
                type={single ? 'radio' : 'checkbox'}
                name={single ? name : undefined}
                checked={checked}
                aria-invalid={hasError || undefined}
                disabled={!modifier.available || (!single && !checked && full)}
                onChange={() => {
                  onChange(toggleChoice(group, selected, modifier.id));
                }}
              />
              {mark}
              <span className="choice__name">{localized(modifier.name, locale)}</span>
              {modifier.available ? null : <Badge tone="warning">{tm('soldOut')}</Badge>}
              {price(modifier.priceDeltaGross)}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
