import type { Prisma } from '@tableflow/database';
import { flowTransitionsForRoles } from '@tableflow/shared';
import {
  CANCEL_REASON_CODES,
  NOTE_REDACTION_REASONS,
  type ActorType,
  type CancelReasonCode,
  type I18nText,
  type NoteRedactionReason,
  type OrderStatus,
  type Role,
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
  /** In every language the menu had (A-216); null on an older order. */
  readonly nameI18n: I18nText | null;
  readonly groupName: string | null;
  readonly priceDeltaGross: number;
}

export interface OrderLineView {
  readonly productName: string;
  /** In every language the menu had (A-216); null on an older order. */
  readonly productNameI18n: I18nText | null;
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
  readonly reasonCode: CancelReasonCode | null;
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
  /** When every note of the order was removed (A-201 part 4); null while they are kept. */
  readonly notesRedactedAt: Date | null;
  readonly notesRedactionReason: NoteRedactionReason | null;
  /** The staff's own text: staff only. */
  readonly cancelReason: string | null;
  /** What the guest is told (A-201). */
  readonly cancelReasonCode: CancelReasonCode | null;
  /**
   * For a CANCELLED order, the status it was cancelled from (PENDING: it was
   * rejected before anyone accepted it). Null for any other order.
   */
  readonly cancelledFrom: OrderStatus | null;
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
    productNameI18n: true,
    unitPriceGross: true,
    quantity: true,
    modifiersTotalGross: true,
    lineTotalGross: true,
    note: { select: { note: true } },
    modifiers: {
      orderBy: { id: 'asc' },
      select: {
        modifierId: true,
        nameSnapshot: true,
        nameI18n: true,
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
  table: { select: { id: true, number: true, name: true } },
  acknowledgedBy: { select: { id: true, name: true } },
  escalation: { select: { escalatedAt: true } },
  // The one transition into CANCELLED (the status is terminal): where it came from.
  // The detail view replaces this with the whole history (HISTORY_SELECT):
  // toStatus is read in both, so the entry is found by it, never by position.
  statusHistory: {
    where: { toStatus: 'CANCELLED' },
    take: 1,
    select: { fromStatus: true, toStatus: true },
  },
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

function lines(row: Pick<OrderRow, 'items'>): StaffOrderLineView[] {
  return row.items.map((item) => ({
    id: item.id,
    productId: item.productId,
    productName: item.productNameSnapshot,
    productNameI18n: item.productNameI18n as I18nText | null,
    quantity: item.quantity,
    unitPriceGross: item.unitPriceGross,
    modifiersTotalGross: item.modifiersTotalGross,
    lineTotalGross: item.lineTotalGross,
    note: item.note?.note ?? null,
    modifiers: item.modifiers.map((modifier) => ({
      modifierId: modifier.modifierId,
      name: modifier.nameSnapshot,
      nameI18n: modifier.nameI18n as I18nText | null,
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
      productNameI18n: line.productNameI18n,
      quantity: line.quantity,
      unitPriceGross: line.unitPriceGross,
      modifiersTotalGross: line.modifiersTotalGross,
      lineTotalGross: line.lineTotalGross,
      note: line.note,
      modifiers: line.modifiers.map((modifier) => ({
        name: modifier.name,
        nameI18n: modifier.nameI18n,
        groupName: modifier.groupName,
        priceDeltaGross: modifier.priceDeltaGross,
      })),
    })),
  };
}

export function toStaffOrderView(
  row: OrderRow,
  roles: readonly Role[],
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
    cancelledFrom:
      row.status === 'CANCELLED'
        ? (row.statusHistory.find((entry) => entry.toStatus === 'CANCELLED')?.fromStatus ?? null)
        : null,
    acknowledgedAt: row.acknowledgedAt,
    acknowledgedBy: row.acknowledgedBy,
    escalatedAt: row.escalation?.escalatedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    items: lines(row),
    allowedTransitions: flowTransitionsForRoles(roles, row.status),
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
          })),
        }),
  };
}
