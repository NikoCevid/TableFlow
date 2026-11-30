import { describe, expect, it } from 'vitest';
import hr from '../../messages/hr.json' with { type: 'json' };
import { boardStatus, columns } from './board.ts';
import { KITCHEN_STEPS, guestStatus } from './guest/order-status.ts';
import { order } from './testing/orders.ts';

/** A-205 phase 2a on the screens: a café order reads as before; a kitchen order says where it is. */
describe('the kitchen flow on the screens', () => {
  it('a café order is accepted, whatever the status (A-182); a kitchen order says where it is', () => {
    for (const status of ['CONFIRMED', 'IN_PREPARATION', 'READY'] as const) {
      expect(boardStatus(status)).toBe('CONFIRMED');
      expect(guestStatus(status)).toBe('CONFIRMED');
      expect(boardStatus(status, 'kitchen')).toBe(status);
      expect(guestStatus(status, 'kitchen')).toBe(status);
    }
    expect(guestStatus('PENDING', 'kitchen')).toBe('PENDING');
    expect(guestStatus('CANCELLED', 'kitchen')).toBe('CANCELLED');
  });

  it('every kitchen status reads in Croatian, for staff and guests', () => {
    for (const step of KITCHEN_STEPS) {
      expect(hr.board.status[step]).toBeTruthy();
      expect((hr.guest.orders.status as Record<string, string>)[step]).toBeTruthy();
      expect((hr.guest.orders.pill as Record<string, string>)[step]).toBeTruthy();
      expect((hr.guest.orders.kitchenStep as Record<string, string>)[step]).toBeTruthy();
    }
    expect(hr.board.action.IN_PREPARATION).toBe('Počni pripremu');
    expect(hr.board.action.READY).toBe('Spremno');
    expect(hr.board.action.DELIVERED).toBe('Posluženo');
    expect(hr.board.action.outsideKitchen).toBe('{action} (mimo kuhinje)');
  });

  it('a kitchen order accepted three hours ago stays in the accepted column; a café order leaves', () => {
    const now = new Date('2026-12-01T20:00:00Z').getTime();
    const long = '2026-12-01T17:00:00.000Z';
    const kitchen = order({
      status: 'READY',
      flow: 'kitchen',
      acknowledgedAt: long,
      updatedAt: long,
      createdAt: long,
      allowedTransitions: ['DELIVERED'],
    });
    const cafe = order({
      status: 'CONFIRMED',
      acknowledgedAt: long,
      updatedAt: long,
      createdAt: long,
    });
    const lists = columns(
      {
        orders: new Map([
          [kitchen.id, kitchen],
          [cafe.id, cafe],
        ]),
        loaded: true,
      },
      now,
    );
    expect(lists.active.CONFIRMED.map((o) => o.id)).toEqual([kitchen.id]);
  });
});
