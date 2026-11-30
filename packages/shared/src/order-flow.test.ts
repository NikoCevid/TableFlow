import { ORDER_STATUSES, ROLES } from '@tableflow/types';
import { describe, expect, it } from 'vitest';
import {
  ACCEPTED_VISIBLE_MINUTES,
  KITCHEN_STALE_MINUTES,
  acceptedVisibleSince,
  flowOf,
  flowTransitionsForRole,
  isFlowTransition,
  isOnBoard,
  isOutsideKitchen,
  isStaleKitchenOrder,
  isTransitionOfFlow,
  transitionsForRole,
  routeOrder,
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

describe('the kitchen flow (A-205 phase 2)', () => {
  it('a café order is A-182 exactly, whatever the helper', () => {
    for (const role of ROLES) {
      for (const from of ORDER_STATUSES) {
        expect(transitionsForRole(role, 'simple', from)).toEqual(
          flowTransitionsForRole(role, from),
        );
        for (const to of ORDER_STATUSES) {
          expect(isTransitionOfFlow('simple', from, to)).toBe(isFlowTransition(from, to));
        }
      }
    }
  });

  it('a kitchen order has every step; who takes which', () => {
    const table = Object.fromEntries(
      ROLES.map((role) => [
        role,
        Object.fromEntries(
          (['PENDING', 'CONFIRMED', 'IN_PREPARATION', 'READY'] as const).map((from) => [
            from,
            transitionsForRole(role, 'kitchen', from),
          ]),
        ),
      ]),
    );
    expect(table).toEqual({
      OWNER: {
        PENDING: ['CONFIRMED', 'CANCELLED'],
        CONFIRMED: ['IN_PREPARATION', 'CANCELLED'],
        IN_PREPARATION: ['READY', 'CANCELLED'],
        READY: ['DELIVERED', 'CANCELLED'],
      },
      MANAGER: {
        PENDING: ['CONFIRMED', 'CANCELLED'],
        CONFIRMED: ['IN_PREPARATION', 'CANCELLED'],
        IN_PREPARATION: ['READY', 'CANCELLED'],
        READY: ['DELIVERED', 'CANCELLED'],
      },
      WAITER: {
        PENDING: ['CONFIRMED', 'CANCELLED'],
        CONFIRMED: ['CANCELLED'],
        IN_PREPARATION: [],
        READY: ['DELIVERED'],
      },
      KITCHEN: {
        PENDING: [],
        CONFIRMED: ['IN_PREPARATION'],
        IN_PREPARATION: ['READY'],
        READY: [],
      },
    });
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        expect(isTransitionOfFlow('kitchen', from, to)).toBe(canTransition(from, to));
      }
    }
  });

  it('a kitchen step by an OWNER or MANAGER is outside the kitchen; by the kitchen it is not', () => {
    expect(isOutsideKitchen('MANAGER', 'CONFIRMED', 'IN_PREPARATION')).toBe(true);
    expect(isOutsideKitchen('OWNER', 'IN_PREPARATION', 'READY')).toBe(true);
    expect(isOutsideKitchen('KITCHEN', 'CONFIRMED', 'IN_PREPARATION')).toBe(false);
    expect(isOutsideKitchen('MANAGER', 'READY', 'DELIVERED')).toBe(false);
    expect(isOutsideKitchen('MANAGER', 'PENDING', 'CONFIRMED')).toBe(false);
  });

  it('flowOf names the snapshot', () => {
    expect(flowOf({ kitchenFlow: false })).toBe('simple');
    expect(flowOf({ kitchenFlow: true })).toBe('kitchen');
  });

  it('a kitchen order stays on the board until served or cancelled', () => {
    const now = new Date('2026-12-01T20:00:00Z');
    const old = new Date(now.getTime() - 3 * 60 * 60_000);
    const order = (status: 'CONFIRMED' | 'READY' | 'DELIVERED', kitchenFlow: boolean) => ({
      status,
      acknowledgedAt: old,
      updatedAt: old,
      kitchenFlow,
    });
    expect(isOnBoard(order('CONFIRMED', true), now)).toBe(true);
    expect(isOnBoard(order('READY', true), now)).toBe(true);
    expect(isOnBoard(order('DELIVERED', true), now)).toBe(false);
    // The café's order, accepted three hours ago: gone, as A-182 says.
    expect(isOnBoard(order('CONFIRMED', false), now)).toBe(false);
  });

  it('"zastarjelo": a kitchen order not served after two hours', () => {
    const now = new Date('2026-12-01T20:00:00Z');
    const at = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    expect(KITCHEN_STALE_MINUTES).toBe(120);
    const kitchen = (status: 'CONFIRMED' | 'READY' | 'DELIVERED' | 'PENDING', minutes: number) => ({
      status,
      kitchenFlow: true,
      createdAt: at(minutes),
    });
    expect(isStaleKitchenOrder(kitchen('READY', 121), now)).toBe(true);
    expect(isStaleKitchenOrder(kitchen('READY', 119), now)).toBe(false);
    expect(isStaleKitchenOrder(kitchen('DELIVERED', 300), now)).toBe(false);
    expect(isStaleKitchenOrder(kitchen('PENDING', 300), now)).toBe(false);
    expect(
      isStaleKitchenOrder({ status: 'CONFIRMED', kitchenFlow: false, createdAt: at(300) }, now),
    ).toBe(false);
  });
});

describe('routeOrder (A-205 phase 2c)', () => {
  const drink = { productStation: null, categoryStation: 'BAR' } as const;
  const food = { productStation: null, categoryStation: 'KITCHEN' } as const;
  const barSnack = { productStation: 'BAR', categoryStation: 'KITCHEN' } as const;
  const kitchenDrink = { productStation: 'KITCHEN', categoryStation: 'BAR' } as const;

  it('a café: every line at the bar, whatever the menu says', () => {
    expect(
      routeOrder({ kitchenFlow: false, stations: false }, [drink, food, kitchenDrink]),
    ).toEqual({ kitchenFlow: false, stations: ['BAR', 'BAR', 'BAR'] });
  });

  it('the kitchen flow without stations: everything to the kitchen', () => {
    expect(routeOrder({ kitchenFlow: true, stations: false }, [drink, food])).toEqual({
      kitchenFlow: true,
      stations: ['KITCHEN', 'KITCHEN'],
    });
  });

  it('with stations: the product, else its category; drinks only is a café order', () => {
    const on = { kitchenFlow: true, stations: true };
    expect(routeOrder(on, [drink, food, barSnack, kitchenDrink])).toEqual({
      kitchenFlow: true,
      stations: ['BAR', 'KITCHEN', 'BAR', 'KITCHEN'],
    });
    expect(routeOrder(on, [drink, barSnack])).toEqual({
      kitchenFlow: false,
      stations: ['BAR', 'BAR'],
    });
    expect(routeOrder(on, [kitchenDrink])).toEqual({ kitchenFlow: true, stations: ['KITCHEN'] });
  });
});
