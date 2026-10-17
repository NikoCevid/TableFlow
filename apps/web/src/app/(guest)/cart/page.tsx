'use client';

import { ApiError, NetworkError } from '@tableflow/api-client';
import { uuidv7 } from '@tableflow/shared';
import { Alert, Button, TextAreaField } from '@tableflow/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { useErrorText } from '../../../components/error-text.tsx';
import { GUEST_ROUTES, GuestShell } from '../../../components/guest/guest-shell.tsx';
import { QuantityStepper } from '../../../components/guest/quantity-stepper.tsx';
import { type GuestMenu, type GuestSession, api, call } from '../../../lib/api.ts';
import { displayMoney } from '../../../lib/format.ts';
import { NOTE_MAX } from '../../../lib/guest/cart.ts';
import { findProduct } from '../../../lib/guest/catalog.ts';
import { keyFor } from '../../../lib/guest/checkout.ts';
import { loadCheckoutKey, saveCheckoutKey } from '../../../lib/guest/checkout-store.ts';
import { isSessionGone, useGuest } from '../../../lib/guest/guest-context.tsx';
import {
  type LineProblem,
  changedTotal,
  conflictReason,
  lineProblems,
} from '../../../lib/guest/order-problems.ts';
import { orderRequest, priceCart } from '../../../lib/guest/pricing.ts';
import { localized } from '../../../lib/guest/text.ts';
import { useMenuLocale } from '../../../lib/guest/use-locale.ts';
import { useGuestMenu } from '../../../lib/guest/use-guest-menu.ts';

export default function CartPage() {
  return <GuestShell>{(session) => <CartView session={session} />}</GuestShell>;
}

function CartView({ session }: { readonly session: GuestSession }) {
  const t = useTranslations('guest');
  const errorText = useErrorText();
  const { state, refresh } = useGuestMenu();
  if (state.status === 'loading') return <p role="status">{t('landing.opening')}</p>;
  if (state.status === 'error') {
    return (
      <Alert tone="danger" live="alert">
        {errorText(state.error)}
      </Alert>
    );
  }
  return <Checkout menu={state.menu} session={session} refreshMenu={refresh} />;
}

type Notice =
  | { readonly kind: 'price'; readonly old: number; readonly total: number }
  | { readonly kind: 'message'; readonly text: string; readonly retry: boolean };

function Checkout({
  menu,
  session,
  refreshMenu,
}: {
  readonly menu: GuestMenu;
  readonly session: GuestSession;
  readonly refreshMenu: () => void;
}) {
  const t = useTranslations('guest');
  const errorText = useErrorText();
  const locale = useMenuLocale();
  const router = useRouter();
  const { cart, dispatch, sessionEnded, reload } = useGuest();
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<ReadonlyMap<number, LineProblem>>(new Map());
  const [notice, setNotice] = useState<Notice | null>(null);
  const [lastTotal, setLastTotal] = useState<number | null>(null);

  if (cart.lines.length === 0) {
    return (
      <div className="tf-stack">
        <h1>{t('cart.title')}</h1>
        <p>{t('cart.empty')}</p>
        <div>
          <Link className="tf-button tf-button--primary" href={GUEST_ROUTES.menu}>
            {t('cart.toMenu')}
          </Link>
        </div>
      </div>
    );
  }

  const priced = priceCart(menu, cart);
  // What the client shows. The server prices again; this is what the guest agrees to.
  const total = priced.ok ? priced.totalGross : null;
  const clientProblems = new Map<number, LineProblem>(problems);
  if (!priced.ok && priced.problem === 'unavailable') {
    for (const entry of priced.unavailable) clientProblems.set(entry.line, 'unavailable');
  }
  if (!priced.ok && priced.problem === 'invalid_selection') {
    for (const entry of priced.invalid) clientProblems.set(entry.line, 'invalid');
  }

  const send = async (expectedTotal: number) => {
    const request = orderRequest(cart, expectedTotal);
    const key = keyFor(loadCheckoutKey(), request, () => uuidv7());
    saveCheckoutKey(key);
    setBusy(true);
    setNotice(null);
    setLastTotal(expectedTotal);
    try {
      const order = await call(
        api().POST('/api/v1/guest/orders', {
          params: { header: { 'Idempotency-Key': key.key } },
          body: request,
        }),
      );
      saveCheckoutKey(null);
      dispatch({ type: 'clear' });
      router.push(`${GUEST_ROUTES.order(order.id)}?placed=1`);
    } catch (error) {
      setBusy(false);
      handleFailure(error, expectedTotal);
    }
  };

  const handleFailure = (error: unknown, expectedTotal: number) => {
    if (isSessionGone(error)) {
      sessionEnded();
      return;
    }
    const newTotal = changedTotal(error);
    if (newTotal !== null) {
      setNotice({ kind: 'price', old: expectedTotal, total: newTotal });
      refreshMenu();
      return;
    }
    const refused = lineProblems(error);
    if (refused.size > 0) {
      setProblems(refused);
      setNotice({ kind: 'message', text: t('cart.unavailable'), retry: false });
      refreshMenu();
      return;
    }
    const reason = conflictReason(error);
    if (reason === 'too_many_open_orders') {
      setNotice({ kind: 'message', text: t('cart.tooMany'), retry: false });
    } else if (reason === 'busy_try_again') {
      setNotice({ kind: 'message', text: t('cart.busy'), retry: true });
    } else if (error instanceof ApiError && error.code === 'ORDERING_PAUSED') {
      setNotice({ kind: 'message', text: t('cart.paused'), retry: false });
      reload();
    } else if (
      error instanceof ApiError &&
      error.code === 'VALIDATION_FAILED' &&
      error.details.reason === 'order_too_large'
    ) {
      setNotice({ kind: 'message', text: t('cart.tooLarge'), retry: false });
    } else if (
      error instanceof NetworkError ||
      (error instanceof ApiError && error.status >= 500)
    ) {
      setNotice({ kind: 'message', text: t('cart.unknown'), retry: true });
    } else {
      setNotice({ kind: 'message', text: errorText(error), retry: false });
    }
  };

  const changeLine = () => {
    setProblems(new Map());
    setNotice(null);
  };

  const canOrder = session.orderingEnabled && total !== null && clientProblems.size === 0;

  return (
    <div className="tf-stack">
      <h1>{t('cart.title')}</h1>
      <ul className="cart-lines">
        {cart.lines.map((line, index) => {
          const product = findProduct(menu, line.productId);
          const name = product === undefined ? '…' : localized(product.name, locale);
          const pricedLine = priced.ok ? priced.lines[index] : undefined;
          const problem = clientProblems.get(index);
          const modifierNames = product?.modifierGroups
            .flatMap((group) => group.modifiers)
            .filter((modifier) => line.modifierIds.includes(modifier.id))
            .map((modifier) => localized(modifier.name, locale));
          return (
            <li
              key={line.key}
              className={`tf-card cart-line${problem === undefined ? '' : ' cart-line--problem'}`}
              data-testid="cart-line"
            >
              <div className="cart-line__top">
                <div>
                  <strong id={`l-${line.key}`}>{name}</strong>
                  {modifierNames === undefined || modifierNames.length === 0 ? null : (
                    <div className="muted">{modifierNames.join(', ')}</div>
                  )}
                </div>
                {pricedLine === undefined ? null : (
                  <span className="price">
                    {displayMoney(pricedLine.lineTotalGross, menu.currency)}
                  </span>
                )}
              </div>
              {problem === undefined ? null : (
                <p className="tf-field__error">
                  {problem === 'unavailable' ? t('cart.unavailableLine') : t('cart.invalidLine')}
                </p>
              )}
              <div className="cart-line__actions">
                <QuantityStepper
                  value={line.quantity}
                  labelledBy={`l-${line.key}`}
                  onChange={(quantity) => {
                    changeLine();
                    dispatch({ type: 'setQuantity', key: line.key, quantity });
                  }}
                />
                <Button
                  variant="ghost"
                  onClick={() => {
                    changeLine();
                    dispatch({ type: 'remove', key: line.key });
                  }}
                >
                  {t('cart.remove', { name })}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
      <TextAreaField
        label={t('cart.note')}
        hint={t('cart.noteHint')}
        value={cart.note}
        maxLength={NOTE_MAX}
        onChange={(event) => {
          dispatch({ type: 'note', note: event.currentTarget.value });
        }}
      />
      <div className="cart-total">
        <span>{t('cart.total')}</span>
        <span data-testid="cart-total">
          {total === null ? '—' : displayMoney(total, menu.currency)}
        </span>
      </div>
      <p className="muted">{t('payNote')}</p>
      {notice?.kind === 'price' ? (
        <Alert tone="warning" live="alert">
          <strong>{t('cart.priceChangedTitle')}</strong>{' '}
          {t('cart.priceChangedBody', {
            total: displayMoney(notice.total, menu.currency),
            old: displayMoney(notice.old, menu.currency),
          })}
        </Alert>
      ) : null}
      {notice?.kind === 'message' ? (
        <Alert tone="danger" live="alert">
          {notice.text}
        </Alert>
      ) : null}
      {notice?.kind === 'price' ? (
        <Button block busy={busy} onClick={() => void send(notice.total)}>
          {t('cart.confirmNewTotal', { total: displayMoney(notice.total, menu.currency) })}
        </Button>
      ) : notice?.kind === 'message' && notice.retry && lastTotal !== null ? (
        <Button block busy={busy} onClick={() => void send(lastTotal)}>
          {t('cart.retry')}
        </Button>
      ) : (
        <Button
          block
          busy={busy}
          disabled={!canOrder}
          onClick={() => {
            if (total !== null) void send(total);
          }}
        >
          {t('cart.order', {
            total: total === null ? '—' : displayMoney(total, menu.currency),
          })}
        </Button>
      )}
    </div>
  );
}
