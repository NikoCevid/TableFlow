import {
  DOMAIN_EVENT_TYPES,
  type DomainEventType,
  type GuestRealtimeEvent,
  REALTIME,
  type RealtimeEvent,
} from '@tableflow/types';

/**
 * Realtime rooms and routing, shared by the API (which puts sockets into rooms)
 * and the worker (which publishes outbox events to rooms). Rooms are chosen by
 * the SERVER from the authenticated principal; a client never names a room.
 */
export const realtimeRooms = {
  /** Every staff socket of a venue: all of the venue's order events. */
  venueStaff: (venueId: string) => `venue:${venueId}:staff`,
  /** The sockets of one staff session (ended on logout / revocation). */
  staffSession: (sessionId: string) => `staff-session:${sessionId}`,
  /** Every staff socket of a user (password change, account disabled). */
  user: (userId: string) => `user:${userId}`,
  /** The sockets of one membership (role change, disabled, removed). */
  member: (memberId: string) => `member:${memberId}`,
  /** One guest session: events of its own orders only. */
  guestSession: (guestSessionId: string) => `guest-session:${guestSessionId}`,
  /** Every guest socket at a table (QR rotation or revocation, table switched off). */
  tableGuests: (tableId: string) => `table:${tableId}:guests`,
  /** Every guest socket of a venue: what changes the menu they are looking at. */
  venueGuests: (venueId: string) => `venue:${venueId}:guests`,
  /** The sockets of one paired kitchen device (A-205 phase 2e): ended at once on revocation. */
  device: (deviceId: string) => `device:${deviceId}`,
} as const;

/** An outbox row as the worker reads it. */
export interface OutboxRecord {
  readonly venueId: string;
  readonly seq: number;
  readonly type: string;
  readonly aggregateId: string;
  readonly payload: unknown;
}

export type RealtimeDelivery =
  | {
      readonly namespace: typeof REALTIME.staffNamespace;
      readonly room: string;
      readonly event: RealtimeEvent;
    }
  | {
      readonly namespace: typeof REALTIME.guestNamespace;
      readonly room: string;
      readonly event: GuestRealtimeEvent;
    };

/** Staff-only events: a guest is never told about them. */
const STAFF_ONLY: ReadonlySet<DomainEventType> = new Set(['order.escalated', 'floor_plan.changed']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isDomainEventType(value: string): value is DomainEventType {
  return (DOMAIN_EVENT_TYPES as readonly string[]).includes(value);
}

/**
 * Where an outbox event goes and what each recipient sees. The payload's
 * business content is never forwarded: only `{type, id, version, seq}` (staff)
 * or `{type, id, version}` (the guest whose order it is). An event this
 * version does not know, or a malformed payload, goes nowhere (and the caller
 * logs it); it is still marked published, because retrying cannot fix it.
 */
export function routeOutboxEvent(record: OutboxRecord): readonly RealtimeDelivery[] {
  if (!isDomainEventType(record.type)) return [];
  const payload = record.payload as { version?: unknown; guestSessionId?: unknown } | null;
  const version = payload?.version;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return [];

  const deliveries: RealtimeDelivery[] = [
    {
      namespace: REALTIME.staffNamespace,
      room: realtimeRooms.venueStaff(record.venueId),
      event: { type: record.type, id: record.aggregateId, version, seq: record.seq },
    },
  ];
  // The whole menu changes for everyone at the venue, and says nothing about anyone.
  if (record.type === 'product.availability_changed') {
    deliveries.push({
      namespace: REALTIME.guestNamespace,
      room: realtimeRooms.venueGuests(record.venueId),
      event: { type: record.type, id: record.aggregateId, version },
    });
    return deliveries;
  }
  const guestSessionId = payload?.guestSessionId;
  if (
    !STAFF_ONLY.has(record.type) &&
    typeof guestSessionId === 'string' &&
    UUID.test(guestSessionId)
  ) {
    deliveries.push({
      namespace: REALTIME.guestNamespace,
      room: realtimeRooms.guestSession(guestSessionId),
      event: { type: record.type, id: record.aggregateId, version },
    });
  }
  return deliveries;
}
