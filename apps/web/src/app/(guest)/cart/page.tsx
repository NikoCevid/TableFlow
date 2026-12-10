'use client';

import { ApiError, callWithResponse } from '@tableflow/api-client';
import { uuidv7 } from '@tableflow/shared';
import type { LocationOutcome } from '@tableflow/types';
import { Alert, Button, Icon, ProductImage, TextAreaField } from '@tableflow/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';
import { useErrorText } from '../../../components/error-text.tsx';
import { GuestShell } from '../../../components/guest/guest-shell.tsx';
import { GUEST_ROUTES } from '../../../components/guest/routes.ts';
import { LocationCheck } from '../../../components/guest/location-check.tsx';
import { Opening } from '../../../components/guest/opening.tsx';
import { QuantityStepper } from '../../../components/guest/quantity-stepper.tsx';
import { API_ORIGIN, type GuestMenu, type GuestSession, api } from '../../../lib/api.ts';
import { useFormat } from '../../../lib/use-format.ts';
import { retryWhileBusy } from '../../../lib/guest/busy-retry.ts';
import { NOTE_MAX, itemCount } from '../../../lib/guest/cart.ts';
import { findProduct, iconOf } from '../../../lib/guest/catalog.ts';
import { type PendingCheckout, newPending, samePurchase } from '../../../lib/guest/checkout.ts';
import { loadPending, savePending } from '../../../lib/guest/checkout-store.ts';
import { isSessionGone, sameSession, useGuest } from '../../../lib/guest/guest-context.tsx';
import {
  type LineProblem,
  changedTotal,
  conflictReason,
  lineProblems,
} from '../../../lib/guest/order-problems.ts';
import { orderRequest, priceCart } from '../../../lib/guest/pricing.ts';
import { failureOutcome } from '../../../lib/guest/send-outcome.ts';
import { needsLocation } from '../../../lib/guest/location.ts';
import { localized } from '../../../lib/guest/text.ts';
import { useMenuLocale } from '../../../lib/guest/use-locale.ts';
import { useGuestMenu } from '../../../lib/guest/use-guest-menu.ts';

/** The basket (Figma 09): what is in it, a note, the informative total, send. */
export default function CartPage() {
  const t = useTranslations('guest.cart');
  return (
    <GuestShell title={t('title')} payNote={false}>
      {(session) => <CartView session={session} />}
    </GuestShell>
  );
}

function CartView({ session }: { readonly session: GuestSession }) {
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
          <Button onClick={refresh}>{t('cart.retryMenu')}</Button>
        </div>
      </div>
    );
  }
  return <Checkout menu={state.menu} session={session} refreshMenu={refresh} />;
}

type Notice =
  | { readonly kind: 'price'; readonly old: number; readonly total: number }
  | { readonly kind: 'earlier'; readonly orderId: string; readonly number: number }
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
  const { displayMoney } = useFormat();
  const t = useTranslations('guest');
  const errorText = useErrorText();
  const locale = useMenuLocale();
  const router = useRouter();
  const { cart, dispatch, sessionEnded, reload, verify } = useGuest();
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<ReadonlyMap<number, LineProblem>>(new Map());
  const [notice, setNotice] = useState<Notice | null>(null);
  const [lastTotal, setLastTotal] = useState<number | null>(null);
  // An order whose outcome is unknown: resolved before anything else is sent.
  const [pending, setPending] = useState<PendingCheckout | null>(loadPending);
  const resolving = useRef(false);
  // A-213 B15: what the location check said in this basket (the session
  // keeps it too; a pass from staff shows when the session is read again).
  const [reported, setReported] = useState<LocationOutcome | null>(null);
  const location = needsLocation(session.location)
    ? { ...session.location, outcome: reported ?? session.location.outcome }
    : session.location;
  const mustCheck = needsLocation(location);

  const priced = priceCart(menu, cart);
  // What the client shows. The server prices again; this is what the guest agrees to.
  const total = priced.ok ? priced.totalGross : null;

  const remember = (next: PendingCheckout | null) => {
    savePending(next);
    setPending(next);
  };

  const handleRefusal = (error: unknown, expectedTotal: number) => {
    if (isSessionGone(error)) {
      sessionEnded(error);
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
    } else if (error instanceof ApiError && error.code === 'LOCATION_REQUIRED') {
      // The venue started checking meanwhile: read the session, ask.
      setReported(null);
      void verify();
    } else if (error instanceof ApiError && error.code === 'ORDERING_PAUSED') {
      setNotice({ kind: 'message', text: t('cart.paused'), retry: false });
      reload();
    } else if (
      error instanceof ApiError &&
      error.code === 'VALIDATION_FAILED' &&
      error.details.reason === 'order_too_large'
    ) {
      setNotice({ kind: 'message', text: t('cart.tooLarge'), retry: false });
    } else {
      setNotice({ kind: 'message', text: errorText(error), retry: false });
    }
  };

  /** Sends one request with its key; decides what to keep from the answer. */
  const post = async (attempt: PendingCheckout) => {
    setBusy(true);
    setNotice(null);
    setLastTotal(attempt.request.expectedTotal);
    try {
      // Another tab may have moved this browser to another table meanwhile.
      const now = await verify();
      if (now === null) return;
      if (!sameSession(now, session)) {
        remember(null);
        setNotice({ kind: 'message', text: t('cart.sessionChanged'), retry: false });
        return;
      }
      // The same key every time: however often it is sent, there is one order.
      const { data: order, response } = await retryWhileBusy(() =>
        callWithResponse(
          api().POST('/api/v1/guest/orders', {
            params: { header: { 'Idempotency-Key': attempt.key } },
            body: attempt.request,
          }),
        ),
      );
      remember(null);
      const replayed = response.headers.get('idempotent-replayed') === 'true';
      const basketUnchanged = samePurchase(
        attempt,
        orderRequest(cart, attempt.request.expectedTotal),
      );
      if (basketUnchanged) {
        dispatch({ type: 'clear' });
        router.push(`${GUEST_ROUTES.order(order.id)}?${replayed ? 'already' : 'placed'}=1`);
        return;
      }
      // The earlier order got through, but the basket changed since: never
      // clear what the guest added; say what happened.
      setNotice({ kind: 'earlier', orderId: order.id, number: order.number });
    } catch (error) {
      if (failureOutcome(error) === 'unknown') {
        remember(attempt);
        setNotice({ kind: 'message', text: t('cart.pendingBody'), retry: true });
        return;
      }
      remember(null);
      handleRefusal(error, attempt.request.expectedTotal);
    } finally {
      setBusy(false);
    }
  };

  // A pending order from before (a lost answer, a reload) is resolved first.
  useEffect(() => {
    if (resolving.current || pending === null) return;
    resolving.current = true;
    void post(pending);
    // Only on arrival: later retries are the guest's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const send = (expectedTotal: number) => {
    if (pending !== null) {
      void post(pending);
      return;
    }
    void post(newPending(orderRequest(cart, expectedTotal), uuidv7()));
  };

  const edit = () => {
    setProblems(new Map());
    setNotice(null);
  };

  if (cart.lines.length === 0 && pending === null) {
    return (
      <div className="tf-stack">
        <h1 className="tf-display guest-page-title">{t('cart.heading')}</h1>
        {notice?.kind === 'earlier' ? <EarlierOrder notice={notice} /> : null}
        <p>{t('cart.empty')}</p>
        <div>
          <Link className="tf-button tf-button--primary" href={GUEST_ROUTES.menu}>
            {t('cart.toMenu')}
          </Link>
        </div>
      </div>
    );
  }

  const clientProblems = new Map<number, LineProblem>(problems);
  if (!priced.ok && priced.problem === 'unavailable') {
    for (const entry of priced.unavailable) clientProblems.set(entry.line, 'unavailable');
  }
  if (!priced.ok && priced.problem === 'invalid_selection') {
    for (const entry of priced.invalid) clientProblems.set(entry.line, 'invalid');
  }
  const locked = pending !== null || busy;
  const canOrder = session.orderingEnabled && total !== null && clientProblems.size === 0;

  return (
    <div className="tf-stack">
      <div>
        <h1 className="tf-display guest-page-title">{t('cart.heading')}</h1>
        <p className="muted">{t('cart.subtitle', { count: itemCount(cart) })}</p>
      </div>
      {pending === null ? null : (
        <Alert tone="warning" live="alert">
          <strong>{t('cart.pendingTitle')}</strong> {t('cart.pendingBody')}
        </Alert>
      )}
      {notice?.kind === 'earlier' ? <EarlierOrder notice={notice} /> : null}
      <ul className="cart-lines">
        {cart.lines.map((line, index) => {
          const product = findProduct(menu, line.productId);
          const name = product === undefined ? '…' : localized(product.name, locale);
          const pricedLine = priced.ok ? priced.lines[index] : undefined;
          const problem = clientProblems.get(index);
          const problemId = `p-${line.key}`;
          const modifierNames = product?.modifierGroups
            .flatMap((group) => group.modifiers)
            .filter((modifier) => line.modifierIds.includes(modifier.id))
            .map((modifier) => localized(modifier.name, locale));
          return (
            <li
              key={line.key}
              className={`cart-line${problem === undefined ? '' : ' cart-line--problem'}`}
              data-testid="cart-line"
              aria-describedby={problem === undefined ? undefined : problemId}
            >
              <ProductImage
                src={
                  product?.imagePath === undefined || product.imagePath === null
                    ? null
                    : `${API_ORIGIN}${product.imagePath}`
                }
                {...(product === undefined ? {} : { icon: iconOf(menu, product) })}
                size="lg"
              />
              <div className="cart-line__body">
                <div className="cart-line__top">
                  <div>
                    <strong id={`l-${line.key}`}>{name}</strong>
                    {modifierNames === undefined || modifierNames.length === 0 ? null : (
                      <div className="muted cart-line__mods">{modifierNames.join(' · ')}</div>
                    )}
                  </div>
                  {pricedLine === undefined ? null : (
                    <span className="price">
                      {displayMoney(pricedLine.lineTotalGross, menu.currency)}
                    </span>
                  )}
                </div>
                {problem === undefined ? null : (
                  <p className="tf-field__error" id={problemId}>
                    {problem === 'unavailable' ? t('cart.unavailableLine') : t('cart.invalidLine')}
                  </p>
                )}
                <div className="cart-line__actions">
                  <QuantityStepper
                    value={line.quantity}
                    labelledBy={`l-${line.key}`}
                    disabled={locked}
                    onChange={(quantity) => {
                      edit();
                      dispatch({ type: 'setQuantity', key: line.key, quantity });
                    }}
                  />
                  <Button
                    variant="ghost"
                    className="cart-line__remove"
                    disabled={locked}
                    aria-label={t('cart.remove', { name })}
                    aria-describedby={problem === undefined ? undefined : problemId}
                    onClick={() => {
                      edit();
                      dispatch({ type: 'remove', key: line.key });
                    }}
                  >
                    {t('cart.removeShort')}
                  </Button>
                </div>
                <LineNote
                  name={name}
                  note={line.note}
                  disabled={locked}
                  onChange={(note) => {
                    edit();
                    dispatch({ type: 'lineNote', key: line.key, note });
                  }}
                />
              </div>
            </li>
          );
        })}
      </ul>
      <Link className="tf-button tf-button--secondary tf-button--block" href={GUEST_ROUTES.menu}>
        <Icon name="plus" />
        {t('cart.addMore')}
      </Link>
      <TextAreaField
        label={t('cart.note')}
        hint={t('cart.noteHint', { count: cart.note.length, max: NOTE_MAX })}
        value={cart.note}
        maxLength={NOTE_MAX}
        disabled={locked}
        onChange={(event) => {
          edit();
          dispatch({ type: 'note', note: event.currentTarget.value });
        }}
      />
      <section className="tf-card tf-card--sand guest-summary" aria-label={t('cart.summary')}>
        <div className="cart-total">
          <span>{t('cart.total')}</span>
          <span data-testid="cart-total">
            {total === null ? '—' : displayMoney(total, menu.currency)}
          </span>
        </div>
        <p className="guest-summary__pay">
          <Icon name="info" />
          <span>{t('payShort')}</span>
        </p>
      </section>
      {notice?.kind === 'price' ? (
        <Alert tone="warning" live="alert">
          <strong>{t('cart.priceChangedTitle')}</strong>{' '}
          {t('cart.priceChangedBody', {
            total: displayMoney(notice.total, menu.currency),
            old: displayMoney(notice.old, menu.currency),
          })}
        </Alert>
      ) : null}
      {notice?.kind === 'message' && pending === null ? (
        <Alert tone="danger" live="alert">
          {notice.text}
        </Alert>
      ) : null}
      {pending !== null ? (
        <Button block busy={busy} onClick={() => void post(pending)}>
          {t('cart.pendingRetry')}
        </Button>
      ) : notice?.kind === 'price' ? (
        <Button
          block
          busy={busy}
          onClick={() => {
            send(notice.total);
          }}
        >
          {t('cart.confirmNewTotal', { total: displayMoney(notice.total, menu.currency) })}
        </Button>
      ) : notice?.kind === 'message' && notice.retry && lastTotal !== null ? (
        <Button
          block
          busy={busy}
          onClick={() => {
            send(lastTotal);
          }}
        >
          {t('cart.retry')}
        </Button>
      ) : mustCheck ? (
        <LocationCheck
          outcome={location.outcome}
          recheck={async () => {
            const now = await verify();
            return now !== null && !needsLocation(now.location);
          }}
          onOutcome={setReported}
          onError={(error) => {
            if (isSessionGone(error)) sessionEnded(error);
            else setNotice({ kind: 'message', text: errorText(error), retry: false });
          }}
        />
      ) : (
        <Button
          block
          busy={busy}
          disabled={!canOrder}
          onClick={() => {
            if (total !== null) send(total);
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

/**
 * The guest's note on one line (A-201 part 2), behind a button so a short
 * basket stays short. Open from the start when the line already has a note.
 * The hint invites a word with the waiter about allergies: it informs, it
 * does not forbid writing one here.
 */
function LineNote({
  name,
  note,
  disabled,
  onChange,
}: {
  readonly name: string;
  readonly note: string;
  readonly disabled: boolean;
  readonly onChange: (note: string) => void;
}) {
  const t = useTranslations('guest.cart');
  const [open, setOpen] = useState(note !== '');
  if (!open) {
    return (
      <div>
        <Button
          variant="ghost"
          className="cart-line__note-toggle"
          disabled={disabled}
          aria-label={t('lineNoteAdd', { name })}
          onClick={() => {
            setOpen(true);
          }}
        >
          <Icon name="note" />
          {t('lineNoteAddShort')}
        </Button>
      </div>
    );
  }
  return (
    <TextAreaField
      label={t('lineNote', { name })}
      hint={t('noteHint', { count: note.length, max: NOTE_MAX })}
      value={note}
      maxLength={NOTE_MAX}
      rows={2}
      disabled={disabled}
      data-testid="cart-line-note"
      onChange={(event) => {
        onChange(event.currentTarget.value);
      }}
    />
  );
}

function EarlierOrder({
  notice,
}: {
  readonly notice: { readonly orderId: string; readonly number: number };
}) {
  const t = useTranslations('guest.cart');
  return (
    <Alert tone="success" live="alert">
      {t('earlierReceived', { number: notice.number })}{' '}
      <Link href={GUEST_ROUTES.order(notice.orderId)}>
        {t('earlierLink', { number: notice.number })}
      </Link>
    </Alert>
  );
}
