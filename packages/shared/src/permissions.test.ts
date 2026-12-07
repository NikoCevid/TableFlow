import { ORDER_STATUSES, ROLES, type OrderStatus, type Role } from '@tableflow/types';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { flowTransitionsForRole, flowTransitionsForRoles } from './order-flow.ts';
import { canTransition } from './order-state.ts';
import {
  PERMISSIONS,
  allowedTransitionsForRole,
  allowedTransitionsForRoles,
  canRolesTransition,
  normalizeRoles,
  permissionsForRoles,
  primaryRole,
  rolesHavePermission,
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
        "analytics.read": "OWNER -",
        "audit.read": "OWNER -",
        "member.change_role": "- -",
        "member.disable": "- -",
        "member.invite": "- -",
        "member.read": "OWNER -",
        "menu.availability": "OWNER WAITER",
        "menu.price": "OWNER -",
        "menu.read": "OWNER WAITER",
        "menu.write": "- -",
        "order.cancel_started": "OWNER -",
        "order.notes.redact": "OWNER -",
        "order.read": "OWNER WAITER",
        "order.transition": "OWNER WAITER",
        "qr.manage": "- -",
        "qr.read": "OWNER -",
        "table.ordering": "OWNER WAITER",
        "table.read": "OWNER WAITER",
        "table.write": "- -",
        "venue.ordering": "OWNER WAITER",
        "venue.read": "OWNER WAITER",
        "venue.update": "- -",
        "venue.update_legal": "- -",
      }
    `);
  });

  it('has no duplicate permissions', () => {
    expect(new Set(PERMISSIONS).size).toBe(PERMISSIONS.length);
  });

  it('only two roles: OWNER and WAITER (A-213)', () => {
    expect(ROLES).toEqual(['OWNER', 'WAITER']);
    expect(isRole('MANAGER')).toBe(false);
    expect(isRole('KITCHEN')).toBe(false);
  });

  it('the waiter is a subset of the owner', () => {
    expect(permissionsFor('WAITER').every((p) => hasPermission('OWNER', p))).toBe(true);
    expect(permissionsFor('OWNER').every((p) => hasPermission('WAITER', p))).toBe(false);
  });

  it('the waiter works the floor and writes nothing but orders, "sold out" and pauses (A-184, A-212 B, A-213)', () => {
    expect(permissionsFor('WAITER')).toEqual([
      'venue.read',
      'venue.ordering',
      'table.read',
      'table.ordering',
      'menu.read',
      'menu.availability',
      'order.read',
      'order.transition',
    ]);
  });

  it("the owner sets nothing up: menu, tables, QR codes, staff and settings are the platform's (A-213)", () => {
    for (const permission of [
      'venue.update',
      'venue.update_legal',
      'member.invite',
      'member.disable',
      'member.change_role',
      'table.write',
      'qr.manage',
      'menu.write',
    ] as const) {
      expect(hasPermission('OWNER', permission), permission).toBe(false);
      expect(platformMayUse(permission), permission).toBe(true);
    }
  });

  it('the platform never sees the evening, nor runs its switches (A-188, A-212 B, A-213)', () => {
    expect(Object.fromEntries(PERMISSIONS.map((p) => [p, platformMayUse(p) ? 'PLATFORM' : '-'])))
      .toMatchInlineSnapshot(`
      {
        "analytics.read": "-",
        "audit.read": "-",
        "member.change_role": "PLATFORM",
        "member.disable": "PLATFORM",
        "member.invite": "PLATFORM",
        "member.read": "PLATFORM",
        "menu.availability": "PLATFORM",
        "menu.price": "-",
        "menu.read": "PLATFORM",
        "menu.write": "PLATFORM",
        "order.cancel_started": "-",
        "order.notes.redact": "-",
        "order.read": "-",
        "order.transition": "-",
        "qr.manage": "PLATFORM",
        "qr.read": "PLATFORM",
        "table.ordering": "-",
        "table.read": "PLATFORM",
        "table.write": "PLATFORM",
        "venue.ordering": "-",
        "venue.read": "PLATFORM",
        "venue.update": "PLATFORM",
        "venue.update_legal": "PLATFORM",
      }
    `);
    for (const permission of [
      'order.read',
      'order.transition',
      'order.notes.redact',
      'audit.read',
      'analytics.read',
      'table.ordering',
      'venue.ordering',
      'menu.price',
    ] as const) {
      expect(platformMayUse(permission), permission).toBe(false);
    }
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

  it('MFA is mandatory for no role (A-192)', () => {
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
        "OWNER": "OWNER WAITER",
        "WAITER": "",
      }
    `);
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

  it('OWNER can perform every valid transition', () => {
    for (const role of ['OWNER'] as const) {
      for (const [from, to] of pairs) {
        expect(canRoleTransition(role, from, to)).toBe(canTransition(from, to));
      }
    }
  });

  it('only OWNER can cancel a started order', () => {
    for (const from of ['IN_PREPARATION', 'READY'] as const) {
      expect(ROLES.filter((role) => canRoleTransition(role, from, 'CANCELLED'))).toEqual(['OWNER']);
    }
  });

  it('allowedTransitionsForRole is consistent with canRoleTransition', () => {
    for (const role of ROLES) {
      for (const from of ORDER_STATUSES) {
        const expected = ORDER_STATUSES.filter((to) => canRoleTransition(role, from, to));
        expect([...allowedTransitionsForRole(role, from)].sort()).toEqual([...expected].sort());
      }
    }
    expect(allowedTransitionsForRole('WAITER', 'READY')).toEqual(['DELIVERED']);
  });
});

/**
 * A-213 B16: a membership may hold several roles; it may do what ANY of them
 * may (the union), never more. The matrix above is unchanged.
 */
describe('several roles per membership (A-213 B16)', () => {
  /** REVIEWED SPECIFICATION: what OWNER + WAITER may, beside each role alone. */
  it('OWNER + WAITER is the union of the two columns', () => {
    const combined = Object.fromEntries(
      PERMISSIONS.map((permission) => [
        permission,
        rolesHavePermission(['OWNER', 'WAITER'], permission) ? 'OWNER+WAITER' : '-',
      ]),
    );
    expect(combined).toMatchInlineSnapshot(`
      {
        "analytics.read": "OWNER+WAITER",
        "audit.read": "OWNER+WAITER",
        "member.change_role": "-",
        "member.disable": "-",
        "member.invite": "-",
        "member.read": "OWNER+WAITER",
        "menu.availability": "OWNER+WAITER",
        "menu.price": "OWNER+WAITER",
        "menu.read": "OWNER+WAITER",
        "menu.write": "-",
        "order.cancel_started": "OWNER+WAITER",
        "order.notes.redact": "OWNER+WAITER",
        "order.read": "OWNER+WAITER",
        "order.transition": "OWNER+WAITER",
        "qr.manage": "-",
        "qr.read": "OWNER+WAITER",
        "table.ordering": "OWNER+WAITER",
        "table.read": "OWNER+WAITER",
        "table.write": "-",
        "venue.ordering": "OWNER+WAITER",
        "venue.read": "OWNER+WAITER",
        "venue.update": "-",
        "venue.update_legal": "-",
      }
    `);
  });

  const someRoles = fc.uniqueArray(fc.constantFrom(...ROLES), { minLength: 1 });

  it('never more than the roles give: each permission comes from one of the roles (property)', () => {
    fc.assert(
      fc.property(someRoles, fc.constantFrom(...PERMISSIONS), (roles, permission) => {
        expect(rolesHavePermission(roles, permission)).toBe(
          roles.some((role) => hasPermission(role, permission)),
        );
        expect(permissionsForRoles(roles).includes(permission)).toBe(
          rolesHavePermission(roles, permission),
        );
      }),
    );
  });

  it('one role is exactly that role; the order and repeats of roles do not matter (property)', () => {
    for (const role of ROLES) expect(permissionsForRoles([role])).toEqual(permissionsFor(role));
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...ROLES), { minLength: 1 }), (roles) => {
        const once = normalizeRoles(roles);
        expect(permissionsForRoles(roles)).toEqual(permissionsForRoles(once));
        expect(once).toEqual(ROLES.filter((role) => roles.includes(role)));
      }),
    );
  });

  it('order transitions are the union too, and stay within the state machine (property)', () => {
    fc.assert(
      fc.property(
        someRoles,
        fc.constantFrom(...ORDER_STATUSES),
        fc.constantFrom(...ORDER_STATUSES),
        (roles, from, to) => {
          expect(canRolesTransition(roles, from, to)).toBe(
            roles.some((role) => canRoleTransition(role, from, to)),
          );
          if (canRolesTransition(roles, from, to)) expect(canTransition(from, to)).toBe(true);
          expect(new Set(allowedTransitionsForRoles(roles, from))).toEqual(
            new Set(roles.flatMap((role) => allowedTransitionsForRole(role, from))),
          );
          expect(new Set(flowTransitionsForRoles(roles, from))).toEqual(
            new Set(roles.flatMap((role) => flowTransitionsForRole(role, from))),
          );
        },
      ),
    );
  });

  it('the primary role is OWNER when held, else WAITER', () => {
    expect(primaryRole(['WAITER', 'OWNER'])).toBe('OWNER');
    expect(primaryRole(['OWNER'])).toBe('OWNER');
    expect(primaryRole(['WAITER'])).toBe('WAITER');
  });
});
