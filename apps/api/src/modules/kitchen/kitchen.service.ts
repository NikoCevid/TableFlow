import { Inject, Injectable } from '@nestjs/common';
import type { Prisma, TransactionClient } from '@tableflow/database';
import {
  ACCEPTED_ORDER_STATUSES,
  canTransition,
  deviceMayTransition,
  uuidv7,
} from '@tableflow/shared';
import { ORDER_STATUS_EVENT, type OrderStatus, type Role } from '@tableflow/types';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { DevicePrincipal, RequestMeta } from '../../common/http/request-context.ts';
import type { KitchenActor } from '../../common/security/policies.ts';
import { CLOCK } from '../../common/tokens.ts';
import { Db } from '../../infra/db/db.service.ts';
import { appendOutboxEvent } from '../../infra/outbox/outbox.ts';
import {
  ORDER_SELECT,
  type OrderRow,
  type StaffOrderView,
  toStaffOrderView,
} from '../orders/order-views.ts';
import { OrdersService } from '../orders/orders.service.ts';

/** More than a kitchen has open at once; the board's 2-hour mark keeps it far below. */
export const KITCHEN_LIST_LIMIT = 200;

export interface KitchenOrderView extends StaffOrderView {
  /** When it was accepted (the kitchen's queue order); null if the history has no such step. */
  readonly acceptedAt: Date | null;
}

/** The kitchen's two steps; the kitchen screen's route takes no other. */
export const KITCHEN_STEP_TARGETS = ['IN_PREPARATION', 'READY'] as const;
export type KitchenStepTarget = (typeof KITCHEN_STEP_TARGETS)[number];

/** A-205 phase 2d/2e: the station whose lines the screen shows (a member's: the kitchen). */
const stationOf = (actor: KitchenActor) =>
  actor.kind === 'device' ? actor.device.station : 'KITCHEN';
/** How a device is treated by the matrix: as KITCHEN (its two steps only). */
const roleOf = (actor: KitchenActor): Role =>
  actor.kind === 'device' ? 'KITCHEN' : actor.principal.role;

function kitchenSelect(station: 'BAR' | 'KITCHEN') {
  return {
    ...ORDER_SELECT,
    items: { ...ORDER_SELECT.items, where: { station } },
    statusHistory: {
      where: { toStatus: 'CONFIRMED' },
      select: { createdAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 1,
    },
  } satisfies Prisma.OrderSelect;
}

type KitchenRow = OrderRow & { readonly statusHistory: readonly { readonly createdAt: Date }[] };

/**
 * A-205 phase 2d: the kitchen screen. Kitchen orders only, with only the
 * lines of the screen's station (`order_items.station`, fixed when the order
 * was made, 2c). Phase 2e: a paired device works it too, in its venue's
 * context (from its session, never the request), as KITCHEN.
 */
@Injectable()
export class KitchenService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(OrdersService) private readonly orders: OrdersService,
  ) {}

  private context(actor: KitchenActor) {
    return actor.kind === 'device'
      ? { venueId: actor.device.venueId }
      : { venueId: actor.principal.venueId, userId: actor.principal.userId };
  }

  private venueOf(actor: KitchenActor): string {
    return actor.kind === 'device' ? actor.device.venueId : actor.principal.venueId;
  }

  /** A venue without the kitchen flow has no kitchen screen (409 feature_disabled). */
  private async assertKitchenFlow(tx: TransactionClient, venueId: string): Promise<void> {
    const on = await tx.venueFeature.findFirst({
      where: { venueId, feature: 'kitchen_flow' },
      select: { feature: true },
    });
    if (on === null) {
      throw new AppError('CONFLICT', {
        details: { reason: 'feature_disabled', feature: 'kitchen_flow' },
      });
    }
  }

  /** Every accepted, unfinished kitchen order with a line of the station: the oldest acceptance first. */
  async list(actor: KitchenActor): Promise<{ items: KitchenOrderView[] }> {
    const venueId = this.venueOf(actor);
    const station = stationOf(actor);
    const rows: KitchenRow[] = await this.db.run(this.context(actor), async (tx) => {
      await this.assertKitchenFlow(tx, venueId);
      return tx.order.findMany({
        where: {
          venueId,
          kitchenFlow: true,
          status: { in: [...ACCEPTED_ORDER_STATUSES] },
          items: { some: { station } },
        },
        select: kitchenSelect(station),
        orderBy: { id: 'asc' },
        take: KITCHEN_LIST_LIMIT,
      });
    });
    const items = rows.map((row) => toKitchenView(row, roleOf(actor)));
    items.sort(
      (a, b) =>
        (a.acceptedAt ?? a.createdAt).getTime() - (b.acceptedAt ?? b.createdAt).getTime() ||
        a.id.localeCompare(b.id),
    );
    return { items };
  }

  /**
   * One kitchen order with a line of the station, in any status (served or
   * cancelled leaves the screen); 404 for any other order.
   */
  async get(actor: KitchenActor, orderId: string): Promise<KitchenOrderView> {
    const row = await this.db.run(this.context(actor), async (tx) => {
      await this.assertKitchenFlow(tx, this.venueOf(actor));
      return this.find(tx, actor, orderId);
    });
    if (row === null) throw new AppError('NOT_FOUND');
    return toKitchenView(row, roleOf(actor));
  }

  /**
   * The kitchen's step from the kitchen screen: start or ready, on a kitchen
   * order of the station. A member goes through the orders' own transition
   * (role, CAS, history, audit); a device through the same compare-and-swap,
   * recorded as DEVICE.
   */
  async transition(
    actor: KitchenActor,
    orderId: string,
    to: KitchenStepTarget,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<{ order: KitchenOrderView; changed: boolean }> {
    if (actor.kind === 'staff') {
      // Only a kitchen order of the screen's station is the kitchen screen's business.
      await this.get(actor, orderId);
      const change = await this.orders.transition(
        actor.principal,
        orderId,
        { to },
        expectedVersion,
        meta,
      );
      return { order: await this.get(actor, orderId), changed: change.changed };
    }
    return this.deviceTransition(actor.device, orderId, to, expectedVersion);
  }

  private async deviceTransition(
    device: DevicePrincipal,
    orderId: string,
    to: KitchenStepTarget,
    expectedVersion: number,
  ): Promise<{ order: KitchenOrderView; changed: boolean }> {
    const now = this.clock.now();
    const actor: KitchenActor = { kind: 'device', device };
    return this.db.run({ venueId: device.venueId }, async (tx) => {
      // Still paired, read under the lock: a revocation a moment ago counts.
      const live = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM venue_devices
         WHERE id = ${device.deviceId}::uuid AND venue_id = ${device.venueId}::uuid
           AND revoked_at IS NULL AND session_token_hash IS NOT NULL
           FOR SHARE`;
      if (live.length === 0) throw new AppError('UNAUTHENTICATED');
      await this.assertKitchenFlow(tx, device.venueId);
      const current = await tx.order.findFirst({
        where: {
          id: orderId,
          venueId: device.venueId,
          kitchenFlow: true,
          items: { some: { station: device.station } },
        },
        select: { status: true, version: true, guestSessionId: true },
      });
      if (current === null) throw new AppError('NOT_FOUND');
      const view = async () => {
        const row = await this.find(tx, actor, orderId);
        if (row === null) throw new AppError('NOT_FOUND');
        return toKitchenView(row, 'KITCHEN');
      };
      if (current.status === to) return { order: await view(), changed: false };
      if (current.version !== expectedVersion) {
        throw new AppError('VERSION_CONFLICT', { details: { current_version: current.version } });
      }
      const from: OrderStatus = current.status;
      if (!canTransition(from, to) || !deviceMayTransition(from, to)) {
        throw new AppError('INVALID_TRANSITION', { details: { from, to } });
      }
      // Compare-and-swap, as for staff. A device acknowledges nobody by name.
      const updated = await tx.$queryRaw<{ version: number }[]>`
        UPDATE orders
           SET status = ${to}::order_status,
               version = version + 1,
               acknowledged_at = COALESCE(acknowledged_at, ${now}::timestamptz)
         WHERE id = ${orderId}::uuid AND venue_id = ${device.venueId}::uuid
           AND version = ${expectedVersion} AND status = ${from}::order_status
        RETURNING version`;
      const version = updated[0]?.version;
      if (version === undefined) {
        const latest = await tx.order.findFirst({
          where: { id: orderId, venueId: device.venueId },
          select: { status: true, version: true },
        });
        if (latest?.status === to) return { order: await view(), changed: false };
        throw new AppError('VERSION_CONFLICT', {
          details: { current_version: latest?.version ?? null },
        });
      }
      await tx.orderStatusHistory.createMany({
        data: [
          {
            id: uuidv7(),
            venueId: device.venueId,
            orderId,
            fromStatus: from,
            toStatus: to,
            actorType: 'DEVICE',
            actorDeviceId: device.deviceId,
            createdAt: now,
          },
        ],
      });
      const order = await view();
      await appendOutboxEvent(tx, {
        venueId: device.venueId,
        type: ORDER_STATUS_EVENT[to],
        aggregateType: 'order',
        aggregateId: orderId,
        payload: { version, status: to, guestSessionId: current.guestSessionId },
        createdAt: now,
      });
      return { order, changed: true };
    });
  }

  private find(tx: TransactionClient, actor: KitchenActor, orderId: string) {
    const station = stationOf(actor);
    return tx.order.findFirst({
      where: {
        id: orderId,
        venueId: this.venueOf(actor),
        kitchenFlow: true,
        items: { some: { station } },
      },
      select: kitchenSelect(station),
    });
  }
}

function toKitchenView(row: KitchenRow, role: Role): KitchenOrderView {
  const { statusHistory, ...order } = row;
  return {
    ...toStaffOrderView(order, role),
    acceptedAt: statusHistory[0]?.createdAt ?? null,
  };
}
