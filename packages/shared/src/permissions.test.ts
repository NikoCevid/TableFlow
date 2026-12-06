import { ORDER_STATUSES, ROLES, type OrderStatus, type Role } from '@tableflow/types';
import { describe, expect, it } from 'vitest';
import { canTransition } from './order-state.ts';
import {
  PERMISSIONS,
  allowedTransitionsForRole,
  canManageRole,
  canRoleTransition,
  hasPermission,
  isPermission,
  isRole,
  permissionsFor,
  platformMayUse,
  roleRequiresMfa,
} from './permissions.ts';

describe('RBAC matrix', () => {
  /**
   * REVIEWED SPECIFICATION. This snapshot is the approved permission matrix
   * (master spec 8.1). Never update it with `-u` without a deliberate review.
   */
  it('matches the approved matrix', () => {
    const matrix = Object.fromEntries(
      PERMISSIONS.map((permission) => [
        permission,
        ROLES.map((role) => (hasPermission(role, permission) ? role : '-')).join(' '),
      ]),
    );
    expect(matrix).toMatchInlineSnapshot(`
      {
        "analytics.read": "OWNER MANAGER - -",
        "audit.read": "OWNER MANAGER - -",
        "member.change_role": "OWNER - - -",
        "member.disable": "OWNER MANAGER - -",
        "member.invite": "OWNER MANAGER - -",
        "member.read": "OWNER MANAGER - -",
        "menu.availability": "OWNER MANAGER WAITER KITCHEN",
        "menu.read": "OWNER MANAGER WAITER KITCHEN",
        "menu.write": "OWNER MANAGER - -",
        "order.cancel_started": "OWNER MANAGER - -",
        "order.notes.redact": "OWNER MANAGER - -",
        "order.read": "OWNER MANAGER WAITER KITCHEN",
        "order.transition": "OWNER MANAGER WAITER KITCHEN",
        "qr.manage": "OWNER MANAGER - -",
        "table.ordering": "OWNER MANAGER WAITER -",
        "table.read": "OWNER MANAGER WAITER KITCHEN",
        "table.write": "OWNER MANAGER - -",
        "venue.read": "OWNER MANAGER WAITER KITCHEN",
        "venue.update": "OWNER MANAGER - -",
        "venue.update_legal": "OWNER - - -",
      }
    `);
  });

  it('has no duplicate permissions', () => {
    expect(new Set(PERMISSIONS).size).toBe(PERMISSIONS.length);
  });

  it('OWNER holds every permission', () => {
    expect(permissionsFor('OWNER')).toEqual(PERMISSIONS);
  });

  it('roles are strictly nested: KITCHEN < WAITER < MANAGER < OWNER (A-212 B: pausing a table)', () => {
    const subset = (a: Role, b: Role) => permissionsFor(a).every((p) => hasPermission(b, p));
    expect(subset('KITCHEN', 'WAITER')).toBe(true);
    expect(subset('WAITER', 'KITCHEN')).toBe(false);
    expect(subset('WAITER', 'MANAGER')).toBe(true);
    expect(subset('MANAGER', 'OWNER')).toBe(true);
    expect(subset('OWNER', 'MANAGER')).toBe(false);
    expect(subset('MANAGER', 'WAITER')).toBe(false);
  });

  it('WAITER and KITCHEN write nothing but orders and "sold out" (A-184); the waiter also pauses a table (A-212 B)', () => {
    const floor = [
      'venue.read',
      'table.read',
      'menu.read',
      'menu.availability',
      'order.read',
      'order.transition',
    ];
    expect(permissionsFor('KITCHEN')).toEqual(floor);
    expect(permissionsFor('WAITER')).toEqual([
      'venue.read',
      'table.read',
      'table.ordering',
      'menu.read',
      'menu.availability',
      'order.read',
      'order.transition',
    ]);
  });

  it('pausing a table is operational: the platform may not (A-188, A-212 B)', () => {
    expect(platformMayUse('table.ordering')).toBe(false);
  });

  it('guards are strict', () => {
    expect(isRole('OWNER')).toBe(true);
    expect(isRole('GUEST')).toBe(false);
    expect(isRole('PLATFORM_ADMIN')).toBe(false);
    expect(isRole('owner')).toBe(false);
    expect(isPermission('menu.write')).toBe(true);
    expect(isPermission('menu.delete')).toBe(false);
    expect(isPermission(undefined)).toBe(false);
  });

  it('MFA is mandatory for OWNER and MANAGER only', () => {
    expect(ROLES.filter(roleRequiresMfa)).toEqual([]);
  });
});

describe('canManageRole()', () => {
  it('matches the approved escalation rules', () => {
    const table = Object.fromEntries(
      ROLES.map((actor) => [
        actor,
        ROLES.filter((target) => canManageRole(actor, target)).join(' '),
      ]),
    );
    expect(table).toMatchInlineSnapshot(`
      {
        "KITCHEN": "",
        "MANAGER": "WAITER KITCHEN",
        "OWNER": "OWNER MANAGER WAITER KITCHEN",
        "WAITER": "",
      }
    `);
  });

  it('a MANAGER can never create or touch an OWNER or another MANAGER', () => {
    expect(canManageRole('MANAGER', 'OWNER')).toBe(false);
    expect(canManageRole('MANAGER', 'MANAGER')).toBe(false);
  });

  it('nobody below MANAGER can manage a role they hold the same or higher', () => {
    for (const actor of ['WAITER', 'KITCHEN'] as const) {
      for (const target of ROLES) expect(canManageRole(actor, target)).toBe(false);
    }
  });
});

describe('canRoleTransition()', () => {
  const pairs: [OrderStatus, OrderStatus][] = ORDER_STATUSES.flatMap((from) =>
    ORDER_STATUSES.map((to): [OrderStatus, OrderStatus] => [from, to]),
  );
  const allowedFor = (role: Role) =>
    pairs.filter(([from, to]) => canRoleTransition(role, from, to)).map(([f, t]) => `${f}->${t}`);

  it('matches the approved per-role transition table', () => {
    expect(Object.fromEntries(ROLES.map((role) => [role, allowedFor(role)])))
      .toMatchInlineSnapshot(`
        {
          "KITCHEN": [
            "CONFIRMED->IN_PREPARATION",
            "IN_PREPARATION->READY",
          ],
          "MANAGER": [
            "PENDING->CONFIRMED",
            "PENDING->CANCELLED",
            "CONFIRMED->IN_PREPARATION",
            "CONFIRMED->DELIVERED",
            "CONFIRMED->CANCELLED",
            "IN_PREPARATION->READY",
            "IN_PREPARATION->CANCELLED",
            "READY->DELIVERED",
            "READY->CANCELLED",
          ],
          "OWNER": [
            "PENDING->CONFIRMED",
            "PENDING->CANCELLED",
            "CONFIRMED->IN_PREPARATION",
            "CONFIRMED->DELIVERED",
            "CONFIRMED->CANCELLED",
            "IN_PREPARATION->READY",
            "IN_PREPARATION->CANCELLED",
            "READY->DELIVERED",
            "READY->CANCELLED",
          ],
          "WAITER": [
            "PENDING->CONFIRMED",
            "PENDING->CANCELLED",
            "CONFIRMED->IN_PREPARATION",
            "CONFIRMED->DELIVERED",
            "CONFIRMED->CANCELLED",
            "IN_PREPARATION->READY",
            "READY->DELIVERED",
          ],
        }
      `);
  });

  it('no role can perform a transition the state machine forbids', () => {
    for (const role of ROLES) {
      for (const [from, to] of pairs) {
        if (!canTransition(from, to)) expect(canRoleTransition(role, from, to)).toBe(false);
      }
    }
  });

  it('OWNER and MANAGER can perform every valid transition', () => {
    for (const role of ['OWNER', 'MANAGER'] as const) {
      for (const [from, to] of pairs) {
        expect(canRoleTransition(role, from, to)).toBe(canTransition(from, to));
      }
    }
  });

  it('only OWNER and MANAGER can cancel a started order', () => {
    for (const from of ['IN_PREPARATION', 'READY'] as const) {
      expect(ROLES.filter((role) => canRoleTransition(role, from, 'CANCELLED'))).toEqual([
        'OWNER',
        'MANAGER',
      ]);
    }
  });

  it('allowedTransitionsForRole is consistent with canRoleTransition', () => {
    for (const role of ROLES) {
      for (const from of ORDER_STATUSES) {
        const expected = ORDER_STATUSES.filter((to) => canRoleTransition(role, from, to));
        expect([...allowedTransitionsForRole(role, from)].sort()).toEqual([...expected].sort());
      }
    }
    expect(allowedTransitionsForRole('KITCHEN', 'PENDING')).toEqual([]);
    expect(allowedTransitionsForRole('WAITER', 'READY')).toEqual(['DELIVERED']);
  });
});
