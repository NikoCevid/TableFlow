import { Inject, Injectable } from '@nestjs/common';
import type { Prisma, TransactionClient } from '@tableflow/database';
import { ACCEPTED_ORDER_STATUSES } from '@tableflow/shared';
import { AppError } from '../../common/errors/app-error.ts';
import type { StaffPrincipal } from '../../common/http/request-context.ts';
import { Db } from '../../infra/db/db.service.ts';
import {
  ORDER_SELECT,
  type OrderRow,
  type StaffOrderView,
  toStaffOrderView,
} from '../orders/order-views.ts';

/** More than a kitchen has open at once; the board's 2-hour mark keeps it far below. */
export const KITCHEN_LIST_LIMIT = 200;

export interface KitchenOrderView extends StaffOrderView {
  /** When it was accepted (the kitchen's queue order); null if the history has no such step. */
  readonly acceptedAt: Date | null;
}

/**
 * A-205 phase 2d: the kitchen screen. Kitchen orders only, with only the
 * lines prepared in the kitchen (`order_items.station`, fixed when the order
 * was made, 2c). Reads only: the steps go through the orders' transitions,
 * where the role decides (KITCHEN: start and ready).
 */
const KITCHEN_SELECT = {
  ...ORDER_SELECT,
  items: { ...ORDER_SELECT.items, where: { station: 'KITCHEN' } },
  statusHistory: {
    where: { toStatus: 'CONFIRMED' },
    select: { createdAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 1,
  },
} satisfies Prisma.OrderSelect;

type KitchenRow = OrderRow & { readonly statusHistory: readonly { readonly createdAt: Date }[] };

@Injectable()
export class KitchenService {
  constructor(@Inject(Db) private readonly db: Db) {}

  private context(principal: StaffPrincipal) {
    return { venueId: principal.venueId, userId: principal.userId };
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

  /** Every accepted, unfinished kitchen order: the oldest acceptance first. */
  async list(principal: StaffPrincipal): Promise<{ items: KitchenOrderView[] }> {
    const rows: KitchenRow[] = await this.db.run(this.context(principal), async (tx) => {
      await this.assertKitchenFlow(tx, principal.venueId);
      return tx.order.findMany({
        where: {
          venueId: principal.venueId,
          kitchenFlow: true,
          status: { in: [...ACCEPTED_ORDER_STATUSES] },
        },
        select: KITCHEN_SELECT,
        orderBy: { id: 'asc' },
        take: KITCHEN_LIST_LIMIT,
      });
    });
    const items = rows.map((row) => toKitchenView(row, principal));
    items.sort(
      (a, b) =>
        (a.acceptedAt ?? a.createdAt).getTime() - (b.acceptedAt ?? b.createdAt).getTime() ||
        a.id.localeCompare(b.id),
    );
    return { items };
  }

  /** One kitchen order in any status (served or cancelled leaves the screen); 404 for any other order. */
  async get(principal: StaffPrincipal, orderId: string): Promise<KitchenOrderView> {
    const row: KitchenRow | null = await this.db.run(this.context(principal), async (tx) => {
      await this.assertKitchenFlow(tx, principal.venueId);
      return tx.order.findFirst({
        where: { id: orderId, venueId: principal.venueId, kitchenFlow: true },
        select: KITCHEN_SELECT,
      });
    });
    if (row === null) throw new AppError('NOT_FOUND');
    return toKitchenView(row, principal);
  }
}

function toKitchenView(row: KitchenRow, principal: StaffPrincipal): KitchenOrderView {
  const { statusHistory, ...order } = row;
  return {
    ...toStaffOrderView(order, principal.role),
    acceptedAt: statusHistory[0]?.createdAt ?? null,
  };
}
