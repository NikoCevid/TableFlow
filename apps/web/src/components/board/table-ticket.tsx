'use client';

import { Alert, Badge, Button, Icon } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import type { StaffOrder } from '../../lib/api.ts';
import { type TableGroup, ticketStep } from '../../lib/board.ts';
import { useFormat } from '../../lib/use-format.ts';

/** One order of a ticket that "Prihvati" did not accept, as the waiter reads it. */
export interface FailedOrder {
  readonly number: number;
  readonly text: string;
}

/**
 * A table's ticket (A-212 C, 9): every order of the table nobody has dealt
 * with, one total, one "Prihvati" that accepts each of them. Rejecting stays
 * per order, on its card. An order "Prihvati" could not accept is marked on
 * its card, and named here with the reason.
 */
export function TableTicket({
  group,
  inPanel = false,
  busy,
  failures,
  renderOrder,
  onAccept,
}: {
  readonly group: TableGroup;
  /** In the table's own panel: the panel already names the table. */
  readonly inPanel?: boolean;
  readonly busy: boolean;
  /** By order id: what the last "Prihvati" of this ticket could not do. */
  readonly failures: ReadonlyMap<string, FailedOrder>;
  readonly renderOrder: (order: StaffOrder) => ReactNode;
  readonly onAccept: (group: TableGroup) => void;
}) {
  const { displayMoney } = useFormat();
  const t = useTranslations('board');
  const titleId = `ticket-${group.tableId}`;
  const steps = group.orders.map(ticketStep);
  // AUTO: the venue accepted them itself; "Prihvati" then only says they were seen.
  const label = steps.includes('accept') ? t('action.CONFIRMED') : t('action.acknowledge');
  const failed = [...failures.values()];
  return (
    <article
      className="tf-card table-ticket"
      aria-labelledby={titleId}
      data-testid="table-ticket"
      data-table-number={group.number}
    >
      <header className="table-ticket__head">
        <h3 id={titleId}>
          <Icon name="bell" />
          {inPanel ? t('ticket.newHeading') : t('table', { number: group.number })}
        </h3>
        <Badge tone="danger" dot>
          {t('ticket.new', { count: group.orders.length })}
        </Badge>
        {group.name === null ? null : <span className="meta">{group.name}</span>}
      </header>
      {failed.length === 0 ? null : (
        <Alert tone="danger" live="alert" className="table-ticket__failed">
          <span data-testid="ticket-failed">
            {failed.map((failure) => (
              <span key={failure.number} className="table-ticket__failure">
                {t('ticket.failed', { number: failure.number, reason: failure.text })}
              </span>
            ))}
            <span>{t('ticket.othersAccepted')}</span>
          </span>
        </Alert>
      )}
      {/* The total and the one "Prihvati" first: seen without scrolling, however many orders. */}
      <p className="order-card__total table-ticket__total">
        <span>{t('ticket.total', { count: group.orders.length })}</span>
        <strong>{displayMoney(sum(group.orders), group.orders[0]?.currency ?? 'EUR')}</strong>
      </p>
      {steps.every((step) => step === null) ? null : (
        <div className="order-actions">
          <Button
            busy={busy}
            onClick={() => {
              onAccept(group);
            }}
          >
            <Icon name="check" />
            {label}
          </Button>
        </div>
      )}
      <ol className="table-ticket__orders">{group.orders.map(renderOrder)}</ol>
    </article>
  );
}

/**
 * A table's accepted orders until "Dovršeno" (A-212 C, 10). Cancelling stays
 * per order, on its card; "Dovršeno" delivers them all at once.
 */
export function TableAccepted({
  group,
  inPanel = false,
  busy,
  mayFinish,
  renderOrder,
  onFinish,
}: {
  readonly group: TableGroup;
  /** In the table's own panel: the panel already names the table. */
  readonly inPanel?: boolean;
  readonly busy: boolean;
  readonly mayFinish: boolean;
  readonly renderOrder: (order: StaffOrder) => ReactNode;
  readonly onFinish: (group: TableGroup) => void;
}) {
  const t = useTranslations('board');
  const titleId = `accepted-${group.tableId}`;
  return (
    <article
      className="tf-card table-accepted"
      aria-labelledby={titleId}
      data-testid="table-accepted"
      data-table-number={group.number}
    >
      <header className="table-ticket__head">
        <h3 id={titleId}>
          <Icon name="check" />
          {inPanel ? t('ticket.acceptedHeading') : t('table', { number: group.number })}
        </h3>
        <Badge tone="warning">{t('ticket.accepted')}</Badge>
        {group.name === null ? null : <span className="meta">{group.name}</span>}
      </header>
      {mayFinish ? (
        <div className="order-actions">
          <Button
            busy={busy}
            onClick={() => {
              onFinish(group);
            }}
          >
            <Icon name="success" />
            {t('finish.action')}
          </Button>
        </div>
      ) : null}
      <ol className="table-ticket__orders">{group.orders.map(renderOrder)}</ol>
    </article>
  );
}

function sum(orders: readonly StaffOrder[]): number {
  let total = 0;
  for (const order of orders) total += order.totalGross;
  return total;
}
