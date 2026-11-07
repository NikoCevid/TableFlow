import { describe, expect, it } from 'vitest';
import { ACCEPTED_VISIBLE_MINUTES } from './order-flow.ts';
import { tableStates, tablesOutsidePlans } from './table-state.ts';

const now = Date.parse('2026-11-07T18:00:00.000Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const order = (table: string, overrides: object = {}) => ({
  table: { id: table },
  status: 'PENDING' as const,
  acknowledgedAt: null,
  createdAt: ago(1),
  updatedAt: ago(1),
  ...overrides,
});
const accepted = (table: string, minutes: number) =>
  order(table, {
    status: 'CONFIRMED',
    acknowledgedAt: ago(minutes),
    updatedAt: ago(minutes),
  });

describe('tableStates', () => {
  it('a table without orders on the board is not listed: it is free', () => {
    expect(tableStates([], now).size).toBe(0);
  });

  it('new orders: how many, and since when the longest one waits', () => {
    const states = tableStates(
      [order('t1', { createdAt: ago(1) }), order('t1', { createdAt: ago(3) })],
      now,
    );
    expect(states.get('t1')).toEqual({
      state: 'NEW',
      newCount: 2,
      acceptedCount: 0,
      oldestNewAt: ago(3),
    });
  });

  it('a new order outweighs an accepted one, in either order', () => {
    for (const orders of [
      [order('t1'), accepted('t1', 1)],
      [accepted('t1', 1), order('t1')],
    ]) {
      expect(tableStates(orders, now).get('t1')).toMatchObject({
        state: 'NEW',
        newCount: 1,
        acceptedCount: 1,
      });
    }
  });

  it('an accepted order shows until its time is over', () => {
    expect(tableStates([accepted('t1', 1)], now).get('t1')).toEqual({
      state: 'ACCEPTED',
      newCount: 0,
      acceptedCount: 1,
      oldestNewAt: null,
    });
    expect(tableStates([accepted('t1', ACCEPTED_VISIBLE_MINUTES + 1)], now).has('t1')).toBe(false);
  });

  it('an order the venue accepted by itself is new until someone has seen it', () => {
    const unseen = order('t1', { status: 'CONFIRMED', updatedAt: ago(500), createdAt: ago(500) });
    expect(tableStates([unseen], now).get('t1')?.state).toBe('NEW');
  });

  it('a finished order leaves the table free', () => {
    for (const status of ['CANCELLED', 'DELIVERED']) {
      expect(tableStates([order('t1', { status })], now).size).toBe(0);
    }
  });

  it('keeps tables apart', () => {
    const states = tableStates([order('t1'), accepted('t2', 1)], now);
    expect(states.get('t1')?.state).toBe('NEW');
    expect(states.get('t2')?.state).toBe('ACCEPTED');
  });
});

describe('tablesOutsidePlans', () => {
  it('lists the tables with an order that no published plan places', () => {
    const states = tableStates([order('t1'), order('t2')], now);
    expect(tablesOutsidePlans(states, new Set(['t1']))).toEqual(['t2']);
    expect(tablesOutsidePlans(states, new Set(['t1', 't2']))).toEqual([]);
  });
});
