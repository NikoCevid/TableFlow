import type { OrderStatus } from './domain.ts';

/** Domain event types written to the transactional outbox and pushed over realtime. */
export const DOMAIN_EVENT_TYPES = [
  'order.created',
  'order.confirmed',
  'order.preparing',
  'order.ready',
  'order.delivered',
  'order.cancelled',
  /** A staff member has seen the order (the "new order" alarm stops). No status change. */
  'order.acknowledged',
] as const;
export type DomainEventType = (typeof DOMAIN_EVENT_TYPES)[number];

/** The event emitted when an order ENTERS the given status. */
export const ORDER_STATUS_EVENT: Readonly<Record<OrderStatus, DomainEventType>> = {
  PENDING: 'order.created',
  CONFIRMED: 'order.confirmed',
  IN_PREPARATION: 'order.preparing',
  READY: 'order.ready',
  DELIVERED: 'order.delivered',
  CANCELLED: 'order.cancelled',
};

/**
 * Realtime payload. Deliberately minimal: it carries no business data, so
 * nothing can leak through a socket and ordering problems cannot corrupt state.
 * The client refetches over REST and ignores versions older than what it holds.
 */
export interface RealtimeEvent {
  readonly type: DomainEventType;
  /** Aggregate id (order id). */
  readonly id: string;
  /** Aggregate version after the change. */
  readonly version: number;
  /** Per-venue, gap-free, monotonically increasing sequence number. */
  readonly seq: number;
}

export const OUTBOX_AGGREGATES = ['order'] as const;
export type OutboxAggregate = (typeof OUTBOX_AGGREGATES)[number];
