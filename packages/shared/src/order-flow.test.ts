import { ORDER_STATUSES, ROLES } from '@tableflow/types';
import { describe, expect, it } from 'vitest';
import { flowTransitionsForRole, isFlowTransition, isOnBoard } from './order-flow.ts';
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

describe('the board (A-212 C: no time limit)', () => {
  const long = new Date(Date.parse('2026-11-06T18:00:00Z') - 10_000 * 60_000);

  it('keeps every order that is waiting or accepted, however old', () => {
    for (const status of ['PENDING', 'CONFIRMED', 'IN_PREPARATION', 'READY'] as const) {
      expect(isOnBoard({ status }), status).toBe(true);
    }
    // Reads only the status: the dates a caller has do not matter.
    expect(isOnBoard({ status: 'CONFIRMED', updatedAt: long } as { status: 'CONFIRMED' })).toBe(
      true,
    );
  });

  it('lets go of a delivered ("Dovršeno") or cancelled order', () => {
    for (const status of ['DELIVERED', 'CANCELLED'] as const) {
      expect(isOnBoard({ status }), status).toBe(false);
    }
  });

  it('"Dovršeno" is not a change of one order: the flow still only accepts or cancels', () => {
    expect(isFlowTransition('CONFIRMED', 'DELIVERED')).toBe(false);
    expect(canTransition('CONFIRMED', 'DELIVERED')).toBe(true);
  });
});
