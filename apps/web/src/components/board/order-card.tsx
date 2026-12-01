'use client';

import { isKitchenStep, isStaleKitchenOrder, isTerminal } from '@tableflow/shared';
import { Badge, Button, Icon } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { type StaffOrder, type TransitionTarget, isTransitionTarget } from '../../lib/api.ts';
import { boardStatus, isAlarming, isUnattended, minutesSince } from '../../lib/board.ts';
import { displayMoney, displayTime } from '../../lib/format.ts';

type Target = TransitionTarget;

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
  kitchen = false,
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
   * The viewer is the kitchen (A-205 phase 2). Anyone else who may take a
   * kitchen step (OWNER, MANAGER: the tablet is down) sees it marked as
   * outside the kitchen.
   */
  readonly kitchen?: boolean;
}) {
  const t = useTranslations('board');
  const tc = useTranslations('cancelReason');
  const [openLine, setOpenLine] = useState<string | null>(null);
  const alarming = isAlarming(order, now, alertSeconds);
  // Accepted by the venue itself (AUTO) and not seen by anyone yet.
  const unseen = isUnattended(order) && order.status !== 'PENDING';
  const forward = order.allowedTransitions
    .filter(isTransitionTarget)
    .filter((status) => status !== 'CANCELLED');
  const canCancel = order.allowedTransitions.includes('CANCELLED');
  const canAcknowledge =
    order.acknowledgedAt === null && order.status !== 'PENDING' && !isTerminal(order.status);
  const titleId = `order-${order.id}`;
  const stale = isStaleKitchenOrder(
    { status: order.status, kitchenFlow: order.flow === 'kitchen', createdAt: order.createdAt },
    now,
  );

  return (
    <article
      className={`tf-card order-card${alarming ? ' order-card--alarm' : ''}${compact ? ' order-card--compact' : ''}`}
      aria-labelledby={titleId}
      data-testid="order-card"
      data-order-number={order.number}
      data-status={order.status}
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
        {t('minutesAgo', { minutes: minutesSince(order.createdAt, now) })} ·{' '}
        {t(`status.${boardStatus(order.status, order.flow)}`)}
      </p>
      {unseen || order.escalatedAt !== null || stale ? (
        <p>
          {unseen ? <Badge tone="warning">{t('unseen')}</Badge> : null}{' '}
          {order.escalatedAt === null ? null : <Badge tone="danger">{t('escalated')}</Badge>}
          {stale ? (
            <Badge tone="warning">
              <span data-testid="order-stale">{t('stale')}</span>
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
              <strong>{line.quantity}×</strong> {line.productName}
            </button>
            {/* A-205 phase 2c: on a kitchen order, a bar line is poured once accepted. */}
            {line.station === 'BAR' ? (
              <Badge>
                <span data-testid="line-bar">{t('barLine')}</span>
              </Badge>
            ) : null}
            {line.modifiers.length === 0 ? null : (
              <div className="mods">{line.modifiers.map((m) => m.name).join(', ')}</div>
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
                  onSoldOut(line.productId, line.productName);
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
      <p className="order-card__total">
        <span>{t('total')}</span>
        <strong>{displayMoney(order.totalGross, order.currency)}</strong>
      </p>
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
              {!kitchen && isKitchenStep(order.status, to)
                ? t('action.outsideKitchen', { action: t(`action.${to}`) })
                : t(`action.${to}`)}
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
