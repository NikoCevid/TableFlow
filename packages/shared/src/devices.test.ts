import { ORDER_STATUSES } from '@tableflow/types';
import { describe, expect, it } from 'vitest';
import { DEVICE_PERMISSIONS, deviceMayTransition, deviceMayUse } from './devices.ts';
import { PLATFORM_SETUP_PERMISSIONS, hasPermission } from './permissions.ts';

describe('the device account (A-205 phase 2e)', () => {
  it('may read and move orders, nothing else (REVIEWED)', () => {
    expect(DEVICE_PERMISSIONS).toMatchInlineSnapshot(`
      [
        "order.read",
        "order.transition",
      ]
    `);
    expect(deviceMayUse('menu.write')).toBe(false);
    expect(deviceMayUse('device.manage')).toBe(false);
  });

  it("moves an order only by the kitchen's two steps", () => {
    const steps = ORDER_STATUSES.flatMap((from) =>
      ORDER_STATUSES.filter((to) => deviceMayTransition(from, to)).map((to) => `${from}->${to}`),
    );
    expect(steps).toEqual(['CONFIRMED->IN_PREPARATION', 'IN_PREPARATION->READY']);
  });

  it('only OWNER and MANAGER pair a device; the platform lists and revokes, never pairs', () => {
    expect(
      ['OWNER', 'MANAGER', 'WAITER', 'KITCHEN'].filter((role) =>
        hasPermission(role as never, 'device.pair'),
      ),
    ).toEqual(['OWNER', 'MANAGER']);
    expect(PLATFORM_SETUP_PERMISSIONS).toContain('device.manage');
    expect(PLATFORM_SETUP_PERMISSIONS).not.toContain('device.pair');
  });
});
