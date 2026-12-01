import { describe, expect, it } from 'vitest';
import hr from '../../messages/hr.json' with { type: 'json' };
import { KITCHEN_COLUMNS, kitchenColumns, kitchenStep, newToPrepare } from './kitchen.ts';
import { order } from './testing/orders.ts';

/** A-205 phase 2d: the kitchen screen's layout and its one step per card. */
describe('the kitchen screen', () => {
  const at = (minute: number) => `2026-12-01T18:${String(minute).padStart(2, '0')}:00.000Z`;

  it('three columns, the oldest acceptance first; café, served and cancelled orders are not there', () => {
    const late = {
      ...order({ id: 'a', status: 'CONFIRMED', flow: 'kitchen', createdAt: at(1) }),
      acceptedAt: at(20),
    };
    const early = {
      ...order({ id: 'b', status: 'CONFIRMED', flow: 'kitchen', createdAt: at(5) }),
      acceptedAt: at(10),
    };
    const cooking = order({ id: 'c', status: 'IN_PREPARATION', flow: 'kitchen', createdAt: at(2) });
    const ready = order({ id: 'd', status: 'READY', flow: 'kitchen', createdAt: at(3) });
    const cafe = order({ id: 'e', status: 'CONFIRMED', flow: 'simple', createdAt: at(4) });
    const served = order({ id: 'f', status: 'DELIVERED', flow: 'kitchen', createdAt: at(4) });
    const columns = kitchenColumns([late, early, cooking, ready, cafe, served]);
    expect(
      Object.fromEntries(KITCHEN_COLUMNS.map((c) => [c, columns[c].map((o) => o.id)])),
    ).toEqual({
      CONFIRMED: ['b', 'a'],
      IN_PREPARATION: ['c'],
      READY: ['d'],
    });
  });

  it('"Počni" then "Spremno", only when the server allows it; nothing once ready', () => {
    const allowed = (status: 'CONFIRMED' | 'IN_PREPARATION' | 'READY', transitions: string[]) =>
      kitchenStep(order({ status, flow: 'kitchen', allowedTransitions: transitions as never }));
    expect(allowed('CONFIRMED', ['IN_PREPARATION'])).toBe('IN_PREPARATION');
    expect(allowed('IN_PREPARATION', ['READY'])).toBe('READY');
    expect(allowed('READY', [])).toBeNull();
    // A waiter's answer (no kitchen step allowed): no button.
    expect(allowed('CONFIRMED', ['CANCELLED'])).toBeNull();
  });

  it('a new order to prepare is announced once', () => {
    const one = order({ id: 'x', status: 'CONFIRMED', flow: 'kitchen' });
    const started = order({ id: 'y', status: 'IN_PREPARATION', flow: 'kitchen' });
    expect(newToPrepare(new Set(), [one, started])).toEqual(['x']);
    expect(newToPrepare(new Set(['x']), [one, started])).toEqual([]);
  });

  it('every text of the screen is in Croatian', () => {
    for (const column of KITCHEN_COLUMNS) expect(hr.kitchen.column[column]).toBeTruthy();
    expect(hr.kitchen.step.IN_PREPARATION).toBe('Počni');
    expect(hr.kitchen.step.READY).toBe('Spremno');
    expect(hr.kitchen.offline).toBe('Niste povezani: prikaz možda nije svjež');
  });
});
