import { describe, expect, it } from 'vitest';
import { columns } from './board.ts';
import { tableStates } from './board-tables.ts';
import {
  FINISH_UNDO_MS,
  type PendingFinish,
  finishOrderIds,
  heldMs,
  withPendingFinishes,
} from './board-finish.ts';
import { order } from './testing/orders.ts';

const TABLE = { id: '0192f000-0000-7000-8000-aaaaaaaaaaaa', number: '4', name: null };
const accepted = () =>
  order({ table: TABLE, status: 'CONFIRMED', acknowledgedAt: '2026-10-10T18:01:00.000Z' });
const byId = (...orders: ReturnType<typeof order>[]) =>
  new Map(orders.map((candidate) => [candidate.id, candidate]));
const pressed = (orderIds: string[], pressedAt = Date.UTC(2026, 9, 10, 19)): PendingFinish => ({
  key: 'k',
  tableId: TABLE.id,
  number: TABLE.number,
  orderIds,
  pressedAt,
  sending: false,
});

describe('"Dovršeno" with "Poništi" (A-214, 3)', () => {
  it('waits 5 seconds for "Poništi"', () => {
    expect(FINISH_UNDO_MS).toBe(5000);
  });

  it("delivers the table's accepted orders, never one that waits or is closed", () => {
    const a = accepted();
    const waiting = order({ table: TABLE });
    const done = order({ table: TABLE, status: 'DELIVERED' });
    expect(finishOrderIds([a, waiting, done])).toEqual([a.id]);
  });

  it('the table shows as finished at once: its accepted orders as delivered, the table free', () => {
    const a = accepted();
    const b = accepted();
    const shown = withPendingFinishes(byId(a, b), [pressed([a.id, b.id])]);
    expect([...shown.values()].map((candidate) => candidate.status)).toEqual([
      'DELIVERED',
      'DELIVERED',
    ]);
    expect(tableStates(shown.values()).has(TABLE.id)).toBe(false);
    const lists = columns({ orders: shown, loaded: true }, '2026-10-10');
    expect(lists.accepted).toEqual([]);
    expect(lists.finishedDelivered.map((candidate) => candidate.id).sort()).toEqual(
      [a.id, b.id].sort(),
    );
    // Nothing can be done to them meanwhile.
    expect(shown.get(a.id)?.allowedTransitions).toEqual([]);
  });

  it('an order that arrives during the 5 seconds is not finished: the table turns new', () => {
    const a = accepted();
    const late = order({ table: TABLE });
    const shown = withPendingFinishes(byId(a, late), [pressed([a.id])]);
    expect(shown.get(late.id)?.status).toBe('PENDING');
    expect(tableStates(shown.values()).get(TABLE.id)?.tone).toBe('new');
  });

  it('an order accepted during the 5 seconds stays accepted', () => {
    const a = accepted();
    const later = accepted();
    const shown = withPendingFinishes(byId(a, later), [pressed([a.id])]);
    expect(shown.get(later.id)?.status).toBe('CONFIRMED');
    expect(tableStates(shown.values()).get(TABLE.id)?.tone).toBe('accepted');
  });

  it('an order the server closed meanwhile is shown as the server has it', () => {
    const cancelled = order({ table: TABLE, status: 'CANCELLED', cancelledFrom: 'CONFIRMED' });
    const shown = withPendingFinishes(byId(cancelled), [pressed([cancelled.id])]);
    expect(shown.get(cancelled.id)).toBe(cancelled);
  });

  it('"Poništi" (nothing pending) puts the table back exactly as it was', () => {
    const orders = byId(accepted(), accepted());
    expect(withPendingFinishes(orders, [])).toBe(orders);
  });

  it('heldMs: how long it waited, never negative, within the server limit', () => {
    expect(heldMs({ pressedAt: 1000 }, 6000)).toBe(5000);
    expect(heldMs({ pressedAt: 6000 }, 1000)).toBe(0);
    expect(heldMs({ pressedAt: 0 }, 3_600_000)).toBe(600_000);
  });
});
