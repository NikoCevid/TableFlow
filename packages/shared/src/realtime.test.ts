import { DOMAIN_EVENT_TYPES, REALTIME } from '@tableflow/types';
import { describe, expect, it } from 'vitest';
import { realtimeRooms, routeOutboxEvent } from './realtime.ts';

const venueId = '01923456-7890-7abc-8def-0123456789ab';
const orderId = '01923456-7890-7abc-8def-00000000000a';
const guestSessionId = '01923456-7890-7abc-8def-00000000000b';

describe('routeOutboxEvent', () => {
  it('order events go to the venue staff with seq, and to the guest whose order it is without seq', () => {
    const deliveries = routeOutboxEvent({
      venueId,
      seq: 41,
      type: 'order.confirmed',
      aggregateId: orderId,
      payload: { version: 1, status: 'CONFIRMED', guestSessionId },
    });
    expect(deliveries).toEqual([
      {
        namespace: REALTIME.staffNamespace,
        room: `venue:${venueId}:staff`,
        event: { type: 'order.confirmed', id: orderId, version: 1, seq: 41 },
      },
      {
        namespace: REALTIME.guestNamespace,
        room: `guest-session:${guestSessionId}`,
        event: { type: 'order.confirmed', id: orderId, version: 1 },
      },
    ]);
  });

  it('never forwards anything else from the payload', () => {
    const deliveries = routeOutboxEvent({
      venueId,
      seq: 1,
      type: 'order.created',
      aggregateId: orderId,
      payload: { version: 0, status: 'PENDING', guestSessionId, total: 999, note: 'secret' },
    });
    for (const delivery of deliveries) {
      expect(Object.keys(delivery.event).sort()).toEqual(
        delivery.namespace === REALTIME.staffNamespace
          ? ['id', 'seq', 'type', 'version']
          : ['id', 'type', 'version'],
      );
    }
  });

  it('escalations are for staff only', () => {
    const deliveries = routeOutboxEvent({
      venueId,
      seq: 7,
      type: 'order.escalated',
      aggregateId: orderId,
      payload: { version: 0, status: 'PENDING', guestSessionId },
    });
    expect(deliveries.map((d) => d.namespace)).toEqual([REALTIME.staffNamespace]);
  });

  it('a floor plan event goes to the staff and to no guest, whatever its payload', () => {
    const deliveries = routeOutboxEvent({
      venueId,
      seq: 8,
      type: 'floor_plan.changed',
      aggregateId: orderId,
      payload: { version: 2, guestSessionId },
    });
    expect(deliveries.map((d) => d.namespace)).toEqual([REALTIME.staffNamespace]);
  });

  it('a table event (A-212 B) goes to the staff and to no guest, whatever its payload', () => {
    const deliveries = routeOutboxEvent({
      venueId,
      seq: 10,
      type: 'table.changed',
      aggregateId: orderId,
      payload: { version: 3, guestSessionId },
    });
    expect(deliveries).toEqual([
      {
        namespace: REALTIME.staffNamespace,
        room: realtimeRooms.venueStaff(venueId),
        event: { type: 'table.changed', id: orderId, version: 3, seq: 10 },
      },
    ]);
  });

  it('"Dovršeno" for a table (A-212 C) goes to the staff only; its orders reach their guests', () => {
    const finished = routeOutboxEvent({
      venueId,
      seq: 11,
      type: 'table.finished',
      aggregateId: orderId,
      payload: { version: 3, guestSessionId },
    });
    expect(finished.map((d) => d.namespace)).toEqual([REALTIME.staffNamespace]);
    const delivered = routeOutboxEvent({
      venueId,
      seq: 12,
      type: 'order.delivered',
      aggregateId: orderId,
      payload: { version: 4, status: 'DELIVERED', guestSessionId },
    });
    expect(delivered.map((d) => d.namespace)).toEqual([
      REALTIME.staffNamespace,
      REALTIME.guestNamespace,
    ]);
  });

  it('a product event reaches the staff and every guest of the venue, without a seq', () => {
    const deliveries = routeOutboxEvent({
      venueId,
      seq: 9,
      type: 'product.availability_changed',
      aggregateId: orderId,
      payload: { version: 4 },
    });
    expect(deliveries).toEqual([
      {
        namespace: REALTIME.staffNamespace,
        room: realtimeRooms.venueStaff(venueId),
        event: { type: 'product.availability_changed', id: orderId, version: 4, seq: 9 },
      },
      {
        namespace: REALTIME.guestNamespace,
        room: realtimeRooms.venueGuests(venueId),
        event: { type: 'product.availability_changed', id: orderId, version: 4 },
      },
    ]);
  });

  it('a menu change (A-214, 5) reaches every guest of the venue, minimal, even with a session in the payload', () => {
    const deliveries = routeOutboxEvent({
      venueId,
      seq: 10,
      type: 'menu.changed',
      aggregateId: orderId,
      // Never sent by the API; if it were, the event still goes to the venue's room only.
      payload: { version: 5, guestSessionId: orderId, priceGross: 450 },
    });
    expect(deliveries).toEqual([
      {
        namespace: REALTIME.staffNamespace,
        room: realtimeRooms.venueStaff(venueId),
        event: { type: 'menu.changed', id: orderId, version: 5, seq: 10 },
      },
      {
        namespace: REALTIME.guestNamespace,
        room: realtimeRooms.venueGuests(venueId),
        event: { type: 'menu.changed', id: orderId, version: 5 },
      },
    ]);
  });

  it('every known event type reaches the staff', () => {
    for (const type of DOMAIN_EVENT_TYPES) {
      const deliveries = routeOutboxEvent({
        venueId,
        seq: 1,
        type,
        aggregateId: orderId,
        payload: { version: 0 },
      });
      expect(deliveries[0]?.namespace).toBe(REALTIME.staffNamespace);
    }
  });

  it.each([
    ['an unknown type', { type: 'order.exploded', payload: { version: 1 } }],
    ['no version', { type: 'order.created', payload: {} }],
    ['a negative version', { type: 'order.created', payload: { version: -1 } }],
    ['a fractional version', { type: 'order.created', payload: { version: 1.5 } }],
    ['a string version', { type: 'order.created', payload: { version: '1' } }],
    ['a null payload', { type: 'order.created', payload: null }],
  ])('%s goes nowhere', (_name, record) => {
    expect(routeOutboxEvent({ venueId, seq: 1, aggregateId: orderId, ...record })).toEqual([]);
  });

  it('a malformed guest session id is not a room', () => {
    const deliveries = routeOutboxEvent({
      venueId,
      seq: 1,
      type: 'order.created',
      aggregateId: orderId,
      payload: { version: 0, guestSessionId: 'x:staff' },
    });
    expect(deliveries).toHaveLength(1);
  });
});

describe('realtimeRooms', () => {
  it('names rooms so that kinds can never collide', () => {
    const id = venueId;
    const names = [
      realtimeRooms.venueStaff(id),
      realtimeRooms.staffSession(id),
      realtimeRooms.user(id),
      realtimeRooms.member(id),
      realtimeRooms.guestSession(id),
      realtimeRooms.tableGuests(id),
    ];
    expect(new Set(names).size).toBe(names.length);
  });
});
