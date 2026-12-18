'use client';

import { ApiError } from '@tableflow/api-client';
import { Alert, Badge } from '@tableflow/ui';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { useRef, useState } from 'react';
import { useAdmin } from '../../../../../../../components/admin/admin-context.tsx';
import { useErrorText } from '../../../../../../../components/error-text.tsx';
import { toLocale } from '../../../../../../../i18n/locales.ts';
import { readBasePrice, withoutBasePrice } from '../../../../../../../lib/admin/base-price.ts';
import { apiFieldErrors } from '../../../../../../../lib/admin/form.ts';
import { priceInput } from '../../../../../../../lib/admin/money-input.ts';
import { can } from '../../../../../../../lib/admin/permissions.ts';
import { useResource } from '../../../../../../../lib/admin/use-resource.ts';
import { type ProductView, api, call, ifMatch } from '../../../../../../../lib/api.ts';
import { useFormat } from '../../../../../../../lib/use-format.ts';

/**
 * Quick entry of base prices (A-225): every product of the venue with its base
 * price on one screen, to type in from an old price list. A row saves when it
 * is left (or with Enter, which goes on to the next price), each with its own
 * If-Match. `?filter=missing`: only the products the guest sees that had none
 * on opening (A-225 B).
 */
export default function BasePricesPage() {
  const t = useTranslations();
  const tb = useTranslations('admin.basePrice');
  const errorText = useErrorText();
  const { displayDay } = useFormat();
  const { venueId, access, routes } = useAdmin();
  const missingOnly = useSearchParams().get('filter') === 'missing';
  const { state } = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}/menu', { params: { path: { venueId } } })),
    [venueId],
  );
  // What was saved here since: the list is not read again, so no row moves while typing.
  const [saved, setSaved] = useState<Readonly<Record<string, ProductView>>>({});

  const menu = state.status === 'ready' ? state.value : null;
  const listed =
    menu === null
      ? []
      : missingOnly
        ? withoutBasePrice(menu.products, menu.categories)
        : menu.products;
  const missing =
    menu === null
      ? 0
      : withoutBasePrice(
          menu.products.map((product) => saved[product.id] ?? product),
          menu.categories,
        ).length;

  return (
    <section>
      <div className="admin-section__head">
        <h2 className="admin-title">{tb('entryTitle')}</h2>
        <Link className="tf-button tf-button--secondary" href={routes.menu(venueId)}>
          {tb('backToMenu')}
        </Link>
      </div>
      {state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {menu === null ? null : !can(access, 'menu.base_price') ? (
        <Alert tone="warning">{t('admin.noAccess')}</Alert>
      ) : (
        <>
          <p className="muted">
            {tb('entryIntro', { date: displayDay(menu.basePriceReferenceDate) })}
          </p>
          <p role="status" data-testid="base-price-missing-count">
            {missing === 0 ? tb('allEntered') : tb('missing', { count: missing })}
          </p>
          {missingOnly ? (
            <p>
              {tb('missingOnly')} <Link href={routes.basePrices(venueId)}>{tb('showAll')}</Link>
            </p>
          ) : null}
          {menu.categories.map((category) => {
            const products = listed.filter((product) => product.categoryId === category.id);
            if (products.length === 0) return null;
            return (
              <section
                key={category.id}
                className="admin-section tf-card"
                aria-labelledby={`base-${category.id}`}
              >
                <h3 id={`base-${category.id}`}>{category.name.hr}</h3>
                <ul className="base-price-rows">
                  {products.map((product) => (
                    <BasePriceRow
                      key={product.id}
                      product={saved[product.id] ?? product}
                      currency={menu.currency}
                      referenceDate={menu.basePriceReferenceDate}
                      onKnown={(next) => {
                        setSaved((current) => ({ ...current, [next.id]: next }));
                      }}
                    />
                  ))}
                </ul>
              </section>
            );
          })}
        </>
      )}
    </section>
  );
}

function BasePriceRow({
  product,
  currency,
  referenceDate,
  onKnown,
}: {
  /** As last known: from the list, or from our own save. */
  readonly product: ProductView;
  readonly currency: string;
  readonly referenceDate: string;
  readonly onKnown: (product: ProductView) => void;
}) {
  const t = useTranslations();
  const tb = useTranslations('admin.basePrice');
  const tv = useTranslations('validation');
  const errorText = useErrorText();
  const locale = toLocale(useLocale());
  const { displayMoney } = useFormat();
  const { venueId } = useAdmin();
  const text = (gross: number | null) => (gross === null ? '' : priceInput(gross, locale));
  const [price, setPrice] = useState(() => text(product.basePriceGross));
  const [date, setDate] = useState(product.basePriceDate ?? referenceDate);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  // One save at a time: Enter and then leaving the row must not send twice.
  const inFlight = useRef(false);
  const errorId = `base-price-error-${product.id}`;
  const name = product.name.hr;

  const save = async () => {
    if (inFlight.current) return;
    // An emptied field changes nothing here: a base price is removed on purpose
    // only, in the product's own dialog.
    if (price.trim() === '') {
      setPrice(text(product.basePriceGross));
      setError(null);
      return;
    }
    const read = readBasePrice(price, date);
    if (!read.ok) {
      setError(tv(Object.values(read.errors)[0] ?? 'invalid'));
      return;
    }
    setError(null);
    const { basePriceGross, basePriceDate } = read.value;
    if (basePriceGross === product.basePriceGross && basePriceDate === product.basePriceDate) {
      return;
    }
    inFlight.current = true;
    setStatus('saving');
    const path = { venueId, productId: product.id };
    try {
      const next = await call(
        api().PUT('/api/v1/venues/{venueId}/products/{productId}/base-price', {
          params: { path, header: { 'If-Match': ifMatch(product.version) } },
          body: { basePriceGross, basePriceDate },
        }),
      );
      onKnown(next);
      setStatus('saved');
    } catch (failure) {
      setStatus('idle');
      const field = Object.values(apiFieldErrors(failure) ?? {})[0];
      if (field !== undefined) {
        setError(tv(field));
      } else if (failure instanceof ApiError && failure.code === 'VERSION_CONFLICT') {
        // Someone changed the product meanwhile: show what it is now, to decide again.
        setError(t('common.conflict'));
        const now = await call(
          api().GET('/api/v1/venues/{venueId}/products/{productId}', { params: { path } }),
        ).catch(() => null);
        if (now !== null) {
          onKnown(now);
          setPrice(text(now.basePriceGross));
          setDate(now.basePriceDate ?? referenceDate);
        }
      } else {
        setError(errorText(failure));
      }
    } finally {
      inFlight.current = false;
    }
  };

  return (
    <li
      className="base-price-row"
      data-testid="base-price-row"
      data-name={name}
      data-status={status}
      onBlur={(event) => {
        // Leaving the row, not moving from the price to its date.
        if (!event.currentTarget.contains(event.relatedTarget)) void save();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        const fields = [...document.querySelectorAll<HTMLInputElement>('[data-base-price-input]')];
        const own = event.currentTarget.querySelector('[data-base-price-input]');
        const next = fields[fields.findIndex((field) => field === own) + 1];
        // The next row's price takes the focus, which saves this one.
        if (next === undefined) {
          void save();
        } else {
          next.focus();
          next.select();
        }
      }}
    >
      <span className="base-price-row__name">
        <strong>{name}</strong>
        <span className="muted">
          {tb('priceNow', { price: displayMoney(product.priceGross, currency) })}
        </span>
        {product.basePriceDate !== null && product.basePriceDate !== referenceDate ? (
          <Badge tone="neutral">{tb('otherDay')}</Badge>
        ) : null}
      </span>
      <input
        className="tf-input base-price-row__price"
        inputMode="decimal"
        data-base-price-input=""
        aria-label={tb('priceOf', { name })}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={error === null ? undefined : errorId}
        value={price}
        // Not disabled while saving: that would take the focus away.
        readOnly={status === 'saving'}
        onChange={(event) => {
          setPrice(event.target.value);
          setStatus('idle');
        }}
      />
      <input
        className="tf-input base-price-row__date"
        type="date"
        aria-label={tb('dateOf', { name })}
        value={date}
        readOnly={status === 'saving'}
        onChange={(event) => {
          setDate(event.target.value);
          setStatus('idle');
        }}
      />
      <span className="base-price-row__status muted" role="status">
        {status === 'saving' ? t('common.loading') : status === 'saved' ? t('common.saved') : ''}
      </span>
      {error === null ? null : (
        <span id={errorId} className="tf-field__error base-price-row__error" role="alert">
          {error}
        </span>
      )}
    </li>
  );
}
