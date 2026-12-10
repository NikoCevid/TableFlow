'use client';

import { isTerminal } from '@tableflow/shared';
import { Badge, type BadgeTone, Button, Icon, type IconName } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { type StaffOrder, type TransitionTarget, isTransitionTarget } from '../../lib/api.ts';
import {
  type ClosedAs,
  boardStatus,
  closedAs,
  isAlarming,
  isUnattended,
  minutesSince,
} from '../../lib/board.ts';
import { useFormat } from '../../lib/use-format.ts';
import { snapshotName } from '../../lib/guest/text.ts';
import { useMenuLocale } from '../../lib/guest/use-locale.ts';

type Target = TransitionTarget;

/** Three different colours, besides the icon and the word: never colour alone. */
const CLOSED_TONE: Readonly<Record<ClosedAs, BadgeTone>> = {
  delivered: 'accent',
  rejected: 'danger',
  cancelled: 'neutral',
};
const CLOSED_ICON: Readonly<Record<ClosedAs, IconName>> = {
  delivered: 'success',
  rejected: 'close',
  cancelled: 'ban',
};

export function OrderCard({
  order,
  now,
  alertSeconds,
  timeZone,
  busy,
  onMove,
  onCancel,
  onAcknowledge,
  onSoldOut,
  compact = false,
  inTicket = false,
  failed = null,
}: {
  readonly order: StaffOrder;
  readonly now: number;
  readonly alertSeconds: number;
  readonly timeZone: string;
  readonly busy: boolean;
  readonly onMove: (order: StaffOrder, to: Target) => void;
  readonly onCancel: (order: StaffOrder) => void;
  readonly onAcknowledge: (order: StaffOrder) => void;
  /** Tapping a line offers to mark its product sold out (seen while taking the order). */
  readonly onSoldOut: (productId: string, name: string) => void;
  /** In a table's panel: the table is the panel's, the card is tighter. */
  readonly compact?: boolean;
  /**
   * Part of a table's ticket (A-212 C, 9): the ticket's "Prihvati" accepts it,
   * so the card has no button of its own for that; rejecting stays here.
   */
  readonly inTicket?: boolean;
  /** The ticket's "Prihvati" did not accept this one: why (A-212 C, 9). */
  readonly failed?: string | null;
}) {
  const locale = useMenuLocale();
  const { displayMoney, displayTime } = useFormat();
  const t = useTranslations('board');
  const tc = useTranslations('cancelReason');
  const [openLine, setOpenLine] = useState<string | null>(null);
  const alarming = isAlarming(order, now, alertSeconds);
  // Accepted by the venue itself (AUTO) and not seen by anyone yet.
  const unseen = isUnattended(order) && order.status !== 'PENDING';
  const forward = inTicket
    ? []
    : order.allowedTransitions
        .filter(isTransitionTarget)
        .filter((status) => status !== 'CANCELLED');
  const canCancel = order.allowedTransitions.includes('CANCELLED');
  const canAcknowledge =
    !inTicket &&
    order.acknowledgedAt === null &&
    order.status !== 'PENDING' &&
    !isTerminal(order.status);
  const titleId = `order-${order.id}`;
  const closed = closedAs(order);

  return (
    <article
      className={`tf-card order-card${alarming ? ' order-card--alarm' : ''}${compact ? ' order-card--compact' : ''}${inTicket ? ' order-card--ticket' : ''}${failed === null ? '' : ' order-card--failed'}`}
      aria-labelledby={titleId}
      data-testid="order-card"
      data-order-number={order.number}
      data-status={order.status}
      data-closed={closed ?? undefined}
      data-failed={failed === null ? undefined : 'true'}
    >
      <header>
        <h3 id={titleId}>{t('order', { number: order.number })}</h3>
        {compact ? null : (
          <>
            <Badge tone="accent">{t('table', { number: order.table.number })}</Badge>
            {order.table.name === null ? null : <span className="meta">{order.table.name}</span>}
          </>
        )}
      </header>
      <p className="meta">
        {displayTime(order.createdAt, timeZone)} ·{' '}
        {t('minutesAgo', { minutes: minutesSince(order.createdAt, now) })}
        {closed === null ? ` · ${t(`status.${boardStatus(order.status)}`)}` : null}
      </p>
      {closed === null ? null : (
        // "Završeno": how it ended, in a word, an icon and a colour (A-212 C).
        <p className="order-card__closed" data-testid="order-closed">
          <Badge tone={CLOSED_TONE[closed]}>
            <Icon name={CLOSED_ICON[closed]} size={14} />
            {t(`closed.${closed}`)}
          </Badge>
        </p>
      )}
      {failed === null ? null : (
        <p className="order-card__failed" data-testid="order-failed">
          <Badge tone="danger">
            <Icon name="close" size={14} />
            {t('ticket.failedMark')}
          </Badge>{' '}
          <span>{failed}</span>
        </p>
      )}
      {unseen || alarming ? (
        <p>
          {unseen ? <Badge tone="warning">{t('unseen')}</Badge> : null}{' '}
          {/* How long it has waited, as on the floor plan (A-213: no "Eskalirano"). */}
          {alarming ? (
            <Badge tone="danger">
              <span data-testid="order-waiting">
                {t('waitingFor', { minutes: minutesSince(order.createdAt, now) })}
              </span>
            </Badge>
          ) : null}
        </p>
      ) : null}
      {alarming ? <span className="tf-visually-hidden">{t('alarmCard')}</span> : null}
      <ul className="order-lines" aria-label={t('items')}>
        {order.items.map((line) => (
          <li key={line.id}>
            <button
              type="button"
              className="order-line"
              aria-expanded={openLine === line.id}
              onClick={() => {
                setOpenLine((current) => (current === line.id ? null : line.id));
              }}
            >
              <strong>{line.quantity}×</strong>{' '}
              {snapshotName(line.productName, line.productNameI18n, locale)}
            </button>
            {line.modifiers.length === 0 ? null : (
              <div className="mods">
                {line.modifiers.map((m) => snapshotName(m.name, m.nameI18n, locale)).join(', ')}
              </div>
            )}
            {line.note === null ? null : (
              <div className="mods line-note" data-testid="line-note">
                <span className="tf-visually-hidden">{t('lineNote')}: </span>
                {line.note}
              </div>
            )}
            {openLine === line.id ? (
              <Button
                variant="secondary"
                onClick={() => {
                  setOpenLine(null);
                  onSoldOut(
                    line.productId,
                    snapshotName(line.productName, line.productNameI18n, locale),
                  );
                }}
              >
                {t('offer.markSoldOut')}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {order.guestNote === null ? null : (
        <p className="order-note">
          <Icon name="note" size={18} />
          <span>
            <span className="tf-visually-hidden">{t('note')}: </span>
            {order.guestNote}
          </span>
        </p>
      )}
      {order.notesRedactionReason === null ? null : (
        <p className="muted" data-testid="notes-redacted">
          {t(`notesRedacted.${order.notesRedactionReason}`)}
        </p>
      )}
      {order.cancelReasonCode === null ? null : (
        <p data-testid="order-cancel-code">
          <strong>{t('cancelCode')}:</strong> {tc(order.cancelReasonCode)}
        </p>
      )}
      {order.cancelReason === null ? null : (
        <p>
          <strong>{t('cancelReason')}:</strong> {order.cancelReason}
        </p>
      )}
      {/* On a ticket, one total for the table is the ticket's (A-212 C). */}
      {inTicket ? null : (
        <p className="order-card__total">
          <span>{t('total')}</span>
          <strong>{displayMoney(order.totalGross, order.currency)}</strong>
        </p>
      )}
      {forward.length === 0 && !canCancel && !canAcknowledge ? null : (
        <div className="order-actions">
          {forward.map((to) => (
            <Button
              key={to}
              busy={busy}
              onClick={() => {
                onMove(order, to);
              }}
            >
              {to === 'CONFIRMED' ? <Icon name="check" /> : null}
              {t(`action.${to}`)}
            </Button>
          ))}
          {canAcknowledge ? (
            <Button
              variant="secondary"
              busy={busy}
              onClick={() => {
                onAcknowledge(order);
              }}
            >
              {t('action.acknowledge')}
            </Button>
          ) : null}
          {canCancel ? (
            <Button
              variant="secondary"
              busy={busy}
              onClick={() => {
                onCancel(order);
              }}
            >
              {order.status === 'PENDING' ? t('action.CANCELLED_PENDING') : t('action.CANCELLED')}
            </Button>
          ) : null}
        </div>
      )}
    </article>
  );
}
