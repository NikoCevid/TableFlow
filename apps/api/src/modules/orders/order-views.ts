import type { Prisma } from '@tableflow/database';
import { allowedTransitionsForRole } from '@tableflow/shared';
import type { ActorType, OrderStatus, Role } from '@tableflow/types';

/**
 * What guests and staff see of an order.
 *
 * An order is NOT a receipt and not a fiscal document: the amounts are the
 * informative sum of the menu prices at the time of ordering. Nothing here is
 * named or shaped like a receipt or a payment.
 */

export interface OrderLineModifierView {
  readonly name: string;
  readonly groupName: string | null;
  readonly priceDeltaGross: number;
}

export interface OrderLineView {
  readonly productName: string;
  readonly quantity: number;
  readonly unitPriceGross: number;
  /** Sum of the modifier deltas, per unit. */
  readonly modifiersTotalGross: number;
  readonly lineTotalGross: number;
  readonly modifiers: readonly OrderLineModifierView[];
}

/** An order as the guest who placed it sees it. No ids of tables, sessions or staff. */
export interface GuestOrderView {
  readonly id: string;
  /** Per venue and business day: what the guest and the waiter call it ("#12"). */
  readonly number: number;
  readonly status: OrderStatus;
  readonly version: number;
  readonly currency: string;
  readonly totalGross: number;
  readonly guestNote: string | null;
  readonly createdAt: Date;
  readonly items: readonly OrderLineView[];
}

export interface StaffOrderLineModifierView extends OrderLineModifierView {
  readonly modifierId: string;
}

export interface StaffOrderLineView extends Omit<OrderLineView, 'modifiers'> {
  readonly id: string;
  readonly productId: string;
  readonly modifiers: readonly StaffOrderLineModifierView[];
}

export interface OrderHistoryEntryView {
  readonly fromStatus: OrderStatus | null;
  readonly toStatus: OrderStatus;
  readonly actorType: ActorType;
  /** The staff member, for STAFF entries. */
  readonly actor: { readonly id: string; readonly name: string } | null;
  readonly reason: string | null;
  readonly createdAt: Date;
}

/** An order as staff see it. */
export interface StaffOrderView {
  readonly id: string;
  readonly number: number;
  /** The venue's business day the order belongs to (`YYYY-MM-DD`). */
  readonly businessDate: string;
  readonly status: OrderStatus;
  readonly version: number;
  readonly table: { readonly id: string; readonly number: string; readonly name: string | null };
  readonly currency: string;
  readonly totalGross: number;
  readonly guestNote: string | null;
  readonly cancelReason: string | null;
  /** When a staff member first saw it; null while it is still "new". */
  readonly acknowledgedAt: Date | null;
  readonly acknowledgedBy: { readonly id: string; readonly name: string } | null;
  /**
   * When nobody had acknowledged it within the venue's alert time (the worker
   * escalated it); null otherwise. Stays set after it is acknowledged.
   */
  readonly escalatedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly items: readonly StaffOrderLineView[];
  /** What the CURRENT user may do with it now. The server checks again on every change. */
  readonly allowedTransitions: readonly OrderStatus[];
  /** Only in the detail view. */
  readonly history?: readonly OrderHistoryEntryView[];
}

const ITEMS = {
  orderBy: { position: 'asc' },
  select: {
    id: true,
    productId: true,
    productNameSnapshot: true,
    unitPriceGross: true,
    quantity: true,
    modifiersTotalGross: true,
    lineTotalGross: true,
    modifiers: {
      orderBy: { id: 'asc' },
      select: {
        modifierId: true,
        nameSnapshot: true,
        groupNameSnapshot: true,
        priceDeltaGross: true,
      },
    },
  },
} satisfies Prisma.Order$itemsArgs;

export const ORDER_SELECT = {
  id: true,
  number: true,
  businessDate: true,
  status: true,
  version: true,
  currency: true,
  totalGross: true,
  guestNote: true,
  cancelReason: true,
  acknowledgedAt: true,
  createdAt: true,
  updatedAt: true,
  table: { select: { id: true, number: true, name: true } },
  acknowledgedBy: { select: { id: true, name: true } },
  escalation: { select: { escalatedAt: true } },
  items: ITEMS,
} satisfies Prisma.OrderSelect;

/** What a guest's view is built from: no staff, no table, nothing internal is even read. */
export const GUEST_ORDER_SELECT = {
  id: true,
  number: true,
  status: true,
  version: true,
  currency: true,
  totalGross: true,
  guestNote: true,
  createdAt: true,
  items: ITEMS,
} satisfies Prisma.OrderSelect;

export const HISTORY_SELECT = {
  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  select: {
    fromStatus: true,
    toStatus: true,
    actorType: true,
    reason: true,
    createdAt: true,
    actorUser: { select: { id: true, name: true } },
  },
} satisfies Prisma.Order$statusHistoryArgs;

export type OrderRow = Prisma.OrderGetPayload<{ select: typeof ORDER_SELECT }>;
export type GuestOrderRow = Prisma.OrderGetPayload<{ select: typeof GUEST_ORDER_SELECT }>;
export type HistoryRow = Prisma.OrderStatusHistoryGetPayload<{
  select: (typeof HISTORY_SELECT)['select'];
}>;

function lines(row: Pick<OrderRow, 'items'>): StaffOrderLineView[] {
  return row.items.map((item) => ({
    id: item.id,
    productId: item.productId,
    productName: item.productNameSnapshot,
    quantity: item.quantity,
    unitPriceGross: item.unitPriceGross,
    modifiersTotalGross: item.modifiersTotalGross,
    lineTotalGross: item.lineTotalGross,
    modifiers: item.modifiers.map((modifier) => ({
      modifierId: modifier.modifierId,
      name: modifier.nameSnapshot,
      groupName: modifier.groupNameSnapshot,
      priceDeltaGross: modifier.priceDeltaGross,
    })),
  }));
}

export function toGuestOrderView(row: GuestOrderRow): GuestOrderView {
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    version: row.version,
    currency: row.currency,
    totalGross: row.totalGross,
    guestNote: row.guestNote,
    createdAt: row.createdAt,
    items: lines(row).map((line) => ({
      productName: line.productName,
      quantity: line.quantity,
      unitPriceGross: line.unitPriceGross,
      modifiersTotalGross: line.modifiersTotalGross,
      lineTotalGross: line.lineTotalGross,
      modifiers: line.modifiers.map((modifier) => ({
        name: modifier.name,
        groupName: modifier.groupName,
        priceDeltaGross: modifier.priceDeltaGross,
      })),
    })),
  };
}

export function toStaffOrderView(
  row: OrderRow,
  role: Role,
  history?: readonly HistoryRow[],
): StaffOrderView {
  return {
    id: row.id,
    number: row.number,
    businessDate: row.businessDate.toISOString().slice(0, 10),
    status: row.status,
    version: row.version,
    table: row.table,
    currency: row.currency,
    totalGross: row.totalGross,
    guestNote: row.guestNote,
    cancelReason: row.cancelReason,
    acknowledgedAt: row.acknowledgedAt,
    acknowledgedBy: row.acknowledgedBy,
    escalatedAt: row.escalation?.escalatedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    items: lines(row),
    allowedTransitions: allowedTransitionsForRole(role, row.status),
    ...(history === undefined
      ? {}
      : {
          history: history.map((entry) => ({
            fromStatus: entry.fromStatus,
            toStatus: entry.toStatus,
            actorType: entry.actorType,
            actor: entry.actorUser,
            reason: entry.reason,
            createdAt: entry.createdAt,
          })),
        }),
  };
}
