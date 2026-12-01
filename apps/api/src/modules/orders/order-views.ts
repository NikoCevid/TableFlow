import type { Prisma } from '@tableflow/database';
import { type OrderFlow, flowOf, transitionsForRole } from '@tableflow/shared';
import {
  CANCEL_REASON_CODES,
  NOTE_REDACTION_REASONS,
  type ActorType,
  type CancelReasonCode,
  type NoteRedactionReason,
  type OrderStatus,
  type Role,
  type Station,
} from '@tableflow/types';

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
  /** The guest's note on this line (A-201 part 2); null when none, or removed (part 4). */
  readonly note: string | null;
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
  /**
   * Why it was rejected or cancelled, as a code the client translates (A-201);
   * null when it was not, or on a cancellation older than the codes. The
   * staff's own text is never part of this view.
   */
  readonly cancelReasonCode: CancelReasonCode | null;
  readonly createdAt: Date;
  readonly items: readonly OrderLineView[];
  /** A-205 phase 2: `kitchen` shows the guest the kitchen's steps; `simple` is A-182. */
  readonly flow: OrderFlow;
}

export interface StaffOrderLineModifierView extends OrderLineModifierView {
  readonly modifierId: string;
}

export interface StaffOrderLineView extends Omit<OrderLineView, 'modifiers'> {
  readonly id: string;
  readonly productId: string;
  /** Where it is prepared (A-205 phase 2c): on a kitchen order only, so a café's view is A-182's. */
  readonly station?: Station;
  readonly modifiers: readonly StaffOrderLineModifierView[];
}

export interface OrderHistoryEntryView {
  readonly fromStatus: OrderStatus | null;
  readonly toStatus: OrderStatus;
  readonly actorType: ActorType;
  /** The staff member, for STAFF entries. */
  readonly actor: { readonly id: string; readonly name: string } | null;
  readonly reason: string | null;
  readonly reasonCode: CancelReasonCode | null;
  readonly createdAt: Date;
  /** A kitchen step taken from the board by an OWNER or MANAGER (A-205 phase 2). */
  readonly outsideKitchen: boolean;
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
  /** When every note of the order was removed (A-201 part 4); null while they are kept. */
  readonly notesRedactedAt: Date | null;
  readonly notesRedactionReason: NoteRedactionReason | null;
  /** The staff's own text: staff only. */
  readonly cancelReason: string | null;
  /** What the guest is told (A-201). */
  readonly cancelReasonCode: CancelReasonCode | null;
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
  /** The flow it was created with (A-205 phase 2): `simple` (A-182) or `kitchen`. */
  readonly flow: OrderFlow;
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
    station: true,
    note: { select: { note: true } },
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
  notesRedactedAt: true,
  notesRedactionReason: true,
  cancelReason: true,
  cancelReasonCode: true,
  acknowledgedAt: true,
  createdAt: true,
  updatedAt: true,
  kitchenFlow: true,
  table: { select: { id: true, number: true, name: true } },
  acknowledgedBy: { select: { id: true, name: true } },
  escalation: { select: { escalatedAt: true } },
  items: ITEMS,
} satisfies Prisma.OrderSelect;

/**
 * What a guest's view is built from: no staff, no table, nothing internal is
 * even read. In particular not `cancelReason` (the staff's text, A-201).
 */
export const GUEST_ORDER_SELECT = {
  id: true,
  number: true,
  status: true,
  version: true,
  currency: true,
  totalGross: true,
  guestNote: true,
  cancelReasonCode: true,
  createdAt: true,
  kitchenFlow: true,
  items: ITEMS,
} satisfies Prisma.OrderSelect;

export const HISTORY_SELECT = {
  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  select: {
    fromStatus: true,
    toStatus: true,
    actorType: true,
    reason: true,
    reasonCode: true,
    createdAt: true,
    outsideKitchen: true,
    actorUser: { select: { id: true, name: true } },
  },
} satisfies Prisma.Order$statusHistoryArgs;

export type OrderRow = Prisma.OrderGetPayload<{ select: typeof ORDER_SELECT }>;
export type GuestOrderRow = Prisma.OrderGetPayload<{ select: typeof GUEST_ORDER_SELECT }>;
export type HistoryRow = Prisma.OrderStatusHistoryGetPayload<{
  select: (typeof HISTORY_SELECT)['select'];
}>;

/** A stored code as the closed type (the database CHECK allows only these). */
function reasonCodeOf(value: string | null): CancelReasonCode | null {
  return value !== null && (CANCEL_REASON_CODES as readonly string[]).includes(value)
    ? (value as CancelReasonCode)
    : null;
}

function redactionReasonOf(value: string | null): NoteRedactionReason | null {
  return value !== null && (NOTE_REDACTION_REASONS as readonly string[]).includes(value)
    ? (value as NoteRedactionReason)
    : null;
}

function lines(row: Pick<OrderRow, 'items' | 'kitchenFlow'>): StaffOrderLineView[] {
  return row.items.map((item) => ({
    id: item.id,
    productId: item.productId,
    ...(row.kitchenFlow ? { station: item.station } : {}),
    productName: item.productNameSnapshot,
    quantity: item.quantity,
    unitPriceGross: item.unitPriceGross,
    modifiersTotalGross: item.modifiersTotalGross,
    lineTotalGross: item.lineTotalGross,
    note: item.note?.note ?? null,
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
    cancelReasonCode: reasonCodeOf(row.cancelReasonCode),
    createdAt: row.createdAt,
    items: lines(row).map((line) => ({
      productName: line.productName,
      quantity: line.quantity,
      unitPriceGross: line.unitPriceGross,
      modifiersTotalGross: line.modifiersTotalGross,
      lineTotalGross: line.lineTotalGross,
      note: line.note,
      modifiers: line.modifiers.map((modifier) => ({
        name: modifier.name,
        groupName: modifier.groupName,
        priceDeltaGross: modifier.priceDeltaGross,
      })),
    })),
    flow: flowOf(row),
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
    notesRedactedAt: row.notesRedactedAt,
    notesRedactionReason: redactionReasonOf(row.notesRedactionReason),
    cancelReason: row.cancelReason,
    cancelReasonCode: reasonCodeOf(row.cancelReasonCode),
    acknowledgedAt: row.acknowledgedAt,
    acknowledgedBy: row.acknowledgedBy,
    escalatedAt: row.escalation?.escalatedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    items: lines(row),
    allowedTransitions: transitionsForRole(role, flowOf(row), row.status),
    flow: flowOf(row),
    ...(history === undefined
      ? {}
      : {
          history: history.map((entry) => ({
            fromStatus: entry.fromStatus,
            toStatus: entry.toStatus,
            actorType: entry.actorType,
            actor: entry.actorUser,
            reason: entry.reason,
            reasonCode: reasonCodeOf(entry.reasonCode),
            createdAt: entry.createdAt,
            outsideKitchen: entry.outsideKitchen,
          })),
        }),
  };
}
