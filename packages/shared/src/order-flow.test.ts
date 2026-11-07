import { ORDER_STATUSES, ROLES } from '@tableflow/types';
import { describe, expect, it } from 'vitest';
import {
  ACCEPTED_VISIBLE_MINUTES,
  acceptedVisibleSince,
  flowTransitionsForRole,
  isFlowTransition,
  isOnBoard,
} from './order-flow.ts';
import { canTransition } from './order-state.ts';
import { canRoleTransition } from './permissions.ts';

describe('the order flow', () => {
  it('accepts a waiting order or cancels; nothing in between', () => {
    const allowed = ORDER_STATUSES.flatMap((from) =>
      ORDER_STATUSES.filter((to) => isFlowTransition(from, to)).map((to) => `${from}>${to}`),
    );
    expect(allowed).toEqual([
      'PENDING>CONFIRMED',
      'PENDING>CANCELLED',
      'CONFIRMED>CANCELLED',
      'IN_PREPARATION>CANCELLED',
      'READY>CANCELLED',
    ]);
  });

  it('leaves the state machine as it is: every flow change is a valid transition', () => {
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        if (isFlowTransition(from, to)) expect(canTransition(from, to)).toBe(true);
      }
    }
    expect(canTransition('CONFIRMED', 'IN_PREPARATION')).toBe(true);
    expect(canTransition('READY', 'DELIVERED')).toBe(true);
  });

  it('gives each role what it may do', () => {
    expect(flowTransitionsForRole('WAITER', 'PENDING')).toEqual(['CONFIRMED', 'CANCELLED']);
    expect(flowTransitionsForRole('WAITER', 'CONFIRMED')).toEqual(['CANCELLED']);
    // Cancelling an order already in preparation stays a manager decision.
    expect(flowTransitionsForRole('WAITER', 'IN_PREPARATION')).toEqual([]);
    expect(flowTransitionsForRole('MANAGER', 'READY')).toEqual(['CANCELLED']);
    // The kitchen never accepted or cancelled, so it only looks.
    for (const from of ORDER_STATUSES) {
      expect(flowTransitionsForRole('KITCHEN', from)).toEqual([]);
    }
    for (const role of ROLES) {
      for (const from of ORDER_STATUSES) {
        for (const to of flowTransitionsForRole(role, from)) {
          expect(canRoleTransition(role, from, to)).toBe(true);
        }
      }
    }
  });
});

describe('the board', () => {
  const now = Date.parse('2026-11-06T18:00:00Z');
  const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000);
  const edge = ACCEPTED_VISIBLE_MINUTES;

  it('measures from the one constant', () => {
    expect(acceptedVisibleSince(now)).toEqual(minutesAgo(edge));
  });

  it('keeps an order nobody has dealt with, however old', () => {
    const long = minutesAgo(10_000);
    expect(isOnBoard({ status: 'PENDING', acknowledgedAt: null, updatedAt: long }, now)).toBe(true);
    // Accepted by the venue itself (AUTO), not seen yet.
    expect(isOnBoard({ status: 'CONFIRMED', acknowledgedAt: null, updatedAt: long }, now)).toBe(
      true,
    );
  });

  it('shows an accepted order until the time is over, then it leaves by itself', () => {
    for (const status of ['CONFIRMED', 'IN_PREPARATION', 'READY'] as const) {
      const at = (minutes: number) =>
        isOnBoard({ status, acknowledgedAt: minutesAgo(60), updatedAt: minutesAgo(minutes) }, now);
      expect(at(0)).toBe(true);
      expect(at(edge)).toBe(true);
      expect(at(edge + 1)).toBe(false);
    }
  });

  it('does not count a finished order', () => {
    for (const status of ['DELIVERED', 'CANCELLED'] as const) {
      expect(isOnBoard({ status, acknowledgedAt: null, updatedAt: minutesAgo(0) }, now)).toBe(
        false,
      );
    }
  });

  it('reads the dates the web app has as well', () => {
    expect(
      isOnBoard(
        {
          status: 'CONFIRMED',
          acknowledgedAt: minutesAgo(1).toISOString(),
          updatedAt: minutesAgo(1).toISOString(),
        },
        now,
      ),
    ).toBe(true);
  });
});
