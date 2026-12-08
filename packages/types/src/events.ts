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
  /**
   * Nobody acknowledged the order within the venue's alert time (worker). Staff
   * only; the order itself does not change (version stays).
   */
  'order.escalated',
  /** What staff see of a floor plan changed (published, renamed, removed). Staff only. */
  'floor_plan.changed',
  /** A product was marked sold out or put back on offer. Staff and every guest of the venue. */
  'product.availability_changed',
  /**
   * A table changed (ordering paused or resumed, or edited): the board's table
   * panel reads it again (A-212 B). Staff only.
   */
  'table.changed',
  /**
   * "Dovršeno" for a table (A-212 C): its accepted orders were delivered (each
   * with its own `order.delivered`) and its guest sessions ended. Staff only.
   */
  'table.finished',
  /**
   * QR ordering for the whole venue stopped or resumed (A-213). Staff and every
   * guest of the venue (it says nothing about anyone): boards and menus read it again.
   */
  'venue.ordering_changed',
  /**
   * The guest's menu changed (A-214, 5): a price, a product or a modifier was
   * changed, added or removed. Staff and every guest of the venue (it says
   * nothing about anyone): menus and baskets read the menu again. The
   * aggregate is the product or modifier, with its version.
   */
  'menu.changed',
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
  /** Aggregate id: the order; or the floor plan, product or table, for events about those. */
  readonly id: string;
  /** Aggregate version after the change. */
  readonly version: number;
  /** Per-venue, gap-free, monotonically increasing sequence number. */
  readonly seq: number;
}

/**
 * What a guest's socket receives: no venue sequence number (it would reveal
 * how busy the venue is). A guest catches up by refetching its own orders.
 */
export type GuestRealtimeEvent = Omit<RealtimeEvent, 'seq'>;

/** Socket.IO contract shared by the API, the worker and the web app. */
export const REALTIME = {
  /** Socket.IO endpoint path on the API origin. */
  path: '/api/v1/realtime',
  staffNamespace: '/staff',
  guestNamespace: '/guest',
  /** Server -> client: one domain event. */
  eventName: 'event',
  /** Server -> client, right before the server disconnects the socket: `{ code }`. */
  endedEventName: 'ended',
} as const;

export const OUTBOX_AGGREGATES = [
  'order',
  'floor_plan',
  'product',
  'modifier',
  'table',
  'venue',
] as const;
export type OutboxAggregate = (typeof OUTBOX_AGGREGATES)[number];
