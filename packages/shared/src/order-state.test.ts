import { ORDER_STATUSES, type OrderStatus } from '@tableflow/types';
import { describe, expect, it } from 'vitest';
import {
  INITIAL_ORDER_STATUS,
  allowedTransitions,
  canTransition,
  isOrderStatus,
  isTerminal,
  requiresManagerApproval,
  requiresReason,
  requiresReasonText,
} from './order-state.ts';

const ALL_PAIRS: [OrderStatus, OrderStatus][] = ORDER_STATUSES.flatMap((from) =>
  ORDER_STATUSES.map((to): [OrderStatus, OrderStatus] => [from, to]),
);

describe('order state machine', () => {
  it('is exactly the approved transition table', () => {
    const table = Object.fromEntries(ORDER_STATUSES.map((s) => [s, allowedTransitions(s)]));
    expect(table).toMatchInlineSnapshot(`
      {
        "CANCELLED": [],
        "CONFIRMED": [
          "IN_PREPARATION",
          "DELIVERED",
          "CANCELLED",
        ],
        "DELIVERED": [],
        "IN_PREPARATION": [
          "READY",
          "CANCELLED",
        ],
        "PENDING": [
          "CONFIRMED",
          "CANCELLED",
        ],
        "READY": [
          "DELIVERED",
          "CANCELLED",
        ],
      }
    `);
  });

  it('has no DRAFT and starts in PENDING', () => {
    expect(INITIAL_ORDER_STATUS).toBe('PENDING');
    expect(ORDER_STATUSES).not.toContain('DRAFT');
  });

  it('canTransition agrees with allowedTransitions for every pair', () => {
    for (const [from, to] of ALL_PAIRS) {
      expect(canTransition(from, to)).toBe(allowedTransitions(from).includes(to));
    }
  });

  it('never allows a self-transition or a move back to PENDING', () => {
    for (const status of ORDER_STATUSES) {
      expect(canTransition(status, status)).toBe(false);
      expect(canTransition(status, 'PENDING')).toBe(false);
    }
  });

  it('terminal statuses are exactly DELIVERED and CANCELLED', () => {
    expect(ORDER_STATUSES.filter(isTerminal)).toEqual(['DELIVERED', 'CANCELLED']);
    for (const to of ORDER_STATUSES) {
      expect(canTransition('DELIVERED', to)).toBe(false);
      expect(canTransition('CANCELLED', to)).toBe(false);
    }
  });

  it('every non-terminal status can reach a terminal one', () => {
    const reachesTerminal = (status: OrderStatus, seen = new Set<OrderStatus>()): boolean => {
      if (isTerminal(status)) return true;
      if (seen.has(status)) return false;
      seen.add(status);
      return allowedTransitions(status).some((next) => reachesTerminal(next, seen));
    };
    for (const status of ORDER_STATUSES) expect(reachesTerminal(status)).toBe(true);
  });

  it('manager approval is needed only to cancel a started order', () => {
    const needing = ALL_PAIRS.filter(([from, to]) => requiresManagerApproval(from, to));
    expect(needing).toEqual([
      ['IN_PREPARATION', 'CANCELLED'],
      ['READY', 'CANCELLED'],
    ]);
  });

  it('a reason is mandatory when cancelling an accepted order', () => {
    const needing = ALL_PAIRS.filter(([from, to]) => requiresReason(from, to));
    expect(needing).toEqual([
      ['CONFIRMED', 'CANCELLED'],
      ['IN_PREPARATION', 'CANCELLED'],
      ['READY', 'CANCELLED'],
    ]);
  });

  it('the staff text is required for an accepted order, and with OTHER even when rejecting (A-201)', () => {
    for (const [from, to] of ALL_PAIRS) {
      expect(requiresReasonText(from, to, null), `${from} -> ${to}`).toBe(requiresReason(from, to));
      expect(requiresReasonText(from, to, 'SOLD_OUT')).toBe(requiresReason(from, to));
      expect(requiresReasonText(from, to, 'OTHER')).toBe(to === 'CANCELLED');
    }
  });

  it('everything needing manager approval also needs a reason and is a valid transition', () => {
    for (const [from, to] of ALL_PAIRS) {
      if (requiresManagerApproval(from, to)) {
        expect(requiresReason(from, to)).toBe(true);
        expect(canTransition(from, to)).toBe(true);
      }
      if (requiresReason(from, to)) expect(canTransition(from, to)).toBe(true);
    }
  });

  it('isOrderStatus is a strict guard', () => {
    expect(isOrderStatus('READY')).toBe(true);
    expect(isOrderStatus('ready')).toBe(false);
    expect(isOrderStatus('DRAFT')).toBe(false);
    expect(isOrderStatus(null)).toBe(false);
    expect(isOrderStatus(1)).toBe(false);
  });
});
