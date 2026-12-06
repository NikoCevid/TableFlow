import { describe, expect, it } from 'vitest';
import {
  type BoardSpace,
  newBySpace,
  offPlan,
  placedOn,
  tableStates,
  waitingForAcceptance,
} from './board-tables.ts';
import { order } from './testing/orders.ts';

const T = (n: number) => `0192f000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const table = (n: number, number = String(n)) => ({ id: T(n), number, name: null });
const at = (minutes: number) =>
  new Date(Date.parse('2026-10-10T18:00:00.000Z') + minutes * 60_000).toISOString();

const pending = (n: number, minute = 0) =>
  order({ table: table(n), createdAt: at(minute), updatedAt: at(minute) });
const accepted = (n: number, minute = 0) =>
  order({
    table: table(n),
    status: 'CONFIRMED',
    acknowledgedAt: at(minute),
    createdAt: at(minute),
    updatedAt: at(minute),
    allowedTransitions: ['CANCELLED'],
  });

const space = (id: string, ...tables: number[]): BoardSpace => ({
  id,
  document: {
    elements: [{ type: 'zone' }, ...tables.map((n) => ({ type: 'table', tableId: T(n) }))],
  },
});

describe('tableStates', () => {
  it('a table without orders on the board is free: not in the map, also after "Dovršeno"', () => {
    expect(tableStates([]).size).toBe(0);
    const done = order({ table: table(2), status: 'DELIVERED', acknowledgedAt: at(0) });
    const cancelled = order({ table: table(3), status: 'CANCELLED', acknowledgedAt: at(0) });
    expect(tableStates([done, cancelled]).size).toBe(0);
  });

  it('new while any order waits; counts them, and times the oldest', () => {
    const states = tableStates([pending(1, 2), accepted(1, 0), pending(1, 1)]);
    expect(states.get(T(1))).toMatchObject({
      tone: 'new',
      newCount: 2,
      pendingCount: 2,
      waitingSince: at(1),
      number: '1',
    });
    expect(states.get(T(1))?.orders.map((o) => o.createdAt)).toEqual([at(0), at(1), at(2)]);
  });

  it('an order the venue accepted itself and nobody has seen is new too, without waiting for acceptance', () => {
    const unseen = { ...accepted(3), acknowledgedAt: null };
    expect(tableStates([unseen]).get(T(3))).toMatchObject({
      tone: 'new',
      newCount: 1,
      pendingCount: 0,
    });
  });

  it('accepted however long ago, until "Dovršeno" delivers it (A-212 C)', () => {
    const old = accepted(4, -600);
    expect(tableStates([old]).get(T(4))).toMatchObject({
      tone: 'accepted',
      acceptedCount: 1,
      newCount: 0,
    });
    const delivered = { ...old, status: 'DELIVERED' as const, version: 2 };
    expect(tableStates([delivered]).has(T(4))).toBe(false);
  });

  it('a table with a new order and accepted ones is new, and counts both', () => {
    expect(tableStates([accepted(6), accepted(6), pending(6)]).get(T(6))).toMatchObject({
      tone: 'new',
      newCount: 1,
      acceptedCount: 2,
    });
  });

  it('a waiting order stays, however old', () => {
    expect(tableStates([pending(5, -600)]).get(T(5))?.tone).toBe('new');
  });
});

describe('spaces', () => {
  const spaces = [space('in', 1, 2), space('out', 3)];

  it('knows where each table is', () => {
    expect([...placedOn(spaces)]).toEqual([
      [T(1), 'in'],
      [T(2), 'in'],
      [T(3), 'out'],
    ]);
  });

  it('counts new orders per space; accepted ones do not count', () => {
    const states = tableStates([pending(1), pending(1), accepted(2), pending(3), pending(9)]);
    expect([...newBySpace(spaces, states)]).toEqual([
      ['in', 2],
      ['out', 1],
    ]);
    expect(waitingForAcceptance(states)).toBe(4);
  });

  it('tables that no space places are listed apart, by number', () => {
    const states = tableStates([
      order({ table: table(12, '12') }),
      order({ table: table(10, '2') }),
      pending(1),
    ]);
    expect(offPlan(spaces, states).map((state) => state.number)).toEqual(['2', '12']);
    expect(offPlan([], states)).toHaveLength(3);
  });
});
