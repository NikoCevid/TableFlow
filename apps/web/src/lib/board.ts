import { isAcceptedStatus, isTerminal } from '@tableflow/shared';
import type { OrderStatus, RealtimeEvent, StaffOrder } from './api.ts';

/**
 * What the waiter dashboard knows about the venue's orders.
 *
 * The server is the only authority: every order in here is exactly what the
 * API returned, and an older version never replaces a newer one (events and
 * answers can arrive out of order). Nothing here decides a status or a price.
 */
export interface BoardState {
  readonly orders: ReadonlyMap<string, StaffOrder>;
  /** A complete load has happened (what is shown is a real picture, maybe an old one). */
  readonly loaded: boolean;
}

export const EMPTY_BOARD: BoardState = { orders: new Map(), loaded: false };

export type BoardAction =
  /** A complete reload: what the server has now replaces everything. */
  | { readonly type: 'replace'; readonly orders: readonly StaffOrder[] }
  /** One order as the server returned it. */
  | { readonly type: 'upsert'; readonly order: StaffOrder };

/**
 * Whether `a` is a later state of the order than `b`. Versions change with
 * every change of the order itself; an escalation is recorded beside the
 * order without a new version, so at the same version the escalated copy is
 * the later one.
 */
export function isNewer(
  a: Pick<StaffOrder, 'version' | 'escalatedAt'>,
  b: Pick<StaffOrder, 'version' | 'escalatedAt'>,
): boolean {
  if (a.version !== b.version) return a.version > b.version;
  return a.escalatedAt !== null && b.escalatedAt === null;
}

export function boardReducer(state: BoardState, action: BoardAction): BoardState {
  switch (action.type) {
    case 'replace': {
      const orders = new Map<string, StaffOrder>();
      for (const order of action.orders) {
        const known = orders.get(order.id);
        if (known === undefined || !isNewer(known, order)) orders.set(order.id, order);
      }
      // A reload is a snapshot taken at one moment; a newer copy that arrived
      // in the meantime (an event, an answer to a click) is kept.
      for (const [id, current] of state.orders) {
        const reloaded = orders.get(id);
        if (reloaded !== undefined && isNewer(current, reloaded)) orders.set(id, current);
      }
      return { orders, loaded: true };
    }
    case 'upsert': {
      const known = state.orders.get(action.order.id);
      if (known !== undefined && !isNewer(action.order, known)) return state;
      const orders = new Map(state.orders);
      orders.set(action.order.id, action.order);
      return { orders, loaded: state.loaded };
    }
  }
}

/** Whether the board already shows what an event announces (see SyncSink.isCurrent). */
export function isCurrent(
  state: BoardState,
  event: Pick<RealtimeEvent, 'id' | 'type' | 'version'>,
): boolean {
  const known = state.orders.get(event.id);
  if (known === undefined || known.version < event.version) return false;
  if (event.type === 'order.escalated') return known.escalatedAt !== null;
  return true;
}

export const ACTIVE_COLUMNS = ['PENDING', 'CONFIRMED'] as const;
export type ActiveColumn = (typeof ACTIVE_COLUMNS)[number];

/**
 * The status as the board calls it: older orders that are in preparation or
 * ready are simply accepted here. The admin order list shows the real status.
 */
export function boardStatus(status: OrderStatus): OrderStatus {
  return isAcceptedStatus(status) ? 'CONFIRMED' : status;
}

/** One table's orders in one column (A-212 C): a ticket, or the accepted ones. */
export interface TableGroup {
  readonly tableId: string;
  readonly number: string;
  readonly name: string | null;
  /** Oldest first. */
  readonly orders: readonly StaffOrder[];
}

export interface BoardColumns {
  /**
   * One ticket per table (A-212 C, 9): every order of the table nobody has
   * dealt with yet. The table waiting longest first.
   */
  readonly tickets: readonly TableGroup[];
  /** Per table, its accepted orders until "Dovršeno" (A-212 C, 10). The longest first. */
  readonly accepted: readonly TableGroup[];
  /** Waiting to be accepted (PENDING), on every table. */
  readonly pendingCount: number;
  /** Accepted, seen and not delivered yet, on every table. */
  readonly acceptedCount: number;
  /** "Završeno": today's delivered, rejected and cancelled orders, newest change first. */
  readonly finished: readonly StaffOrder[];
  /** Of "Završeno", the delivered ones: shown first. */
  readonly finishedDelivered: readonly StaffOrder[];
  /** Of "Završeno", the rejected and cancelled ones: folded under the delivered. */
  readonly finishedOther: readonly StaffOrder[];
}

const byCreated = (a: StaffOrder, b: StaffOrder) =>
  a.createdAt === b.createdAt ? a.number - b.number : a.createdAt < b.createdAt ? -1 : 1;
const byUpdatedDesc = (a: StaffOrder, b: StaffOrder) =>
  a.updatedAt === b.updatedAt ? b.number - a.number : a.updatedAt < b.updatedAt ? 1 : -1;

function groupByTable(orders: readonly StaffOrder[]): TableGroup[] {
  const groups = new Map<string, StaffOrder[]>();
  for (const order of [...orders].sort(byCreated)) {
    const list = groups.get(order.table.id);
    if (list === undefined) groups.set(order.table.id, [order]);
    else list.push(order);
  }
  // Insertion order follows each table's oldest order.
  return [...groups.values()].flatMap((list) => {
    const first = list[0];
    if (first === undefined) return [];
    return [
      {
        tableId: first.table.id,
        number: first.table.number,
        name: first.table.name,
        orders: list,
      },
    ];
  });
}

/**
 * What the board shows. An accepted order stays until "Dovršeno" for its
 * table or a cancellation (A-212 C: the 15-minute rule of A-182 is gone).
 * `today` is the venue's business date: "Završeno" is that day's (null: every
 * finished order the board has).
 */
export function columns(state: BoardState, today: string | null): BoardColumns {
  const unattended: StaffOrder[] = [];
  const accepted: StaffOrder[] = [];
  const finished: StaffOrder[] = [];
  for (const order of state.orders.values()) {
    if (isTerminal(order.status)) {
      if (today === null || order.businessDate === today) finished.push(order);
    } else if (isUnattended(order)) unattended.push(order);
    else accepted.push(order);
  }
  finished.sort(byUpdatedDesc);
  return {
    tickets: groupByTable(unattended),
    accepted: groupByTable(accepted),
    pendingCount: unattended.filter((order) => order.status === 'PENDING').length,
    acceptedCount: accepted.length,
    finished,
    finishedDelivered: finished.filter((order) => order.status === 'DELIVERED'),
    finishedOther: finished.filter((order) => order.status !== 'DELIVERED'),
  };
}

/** How a finished order ended, as "Završeno" marks it. */
export type ClosedAs = 'delivered' | 'rejected' | 'cancelled';

/**
 * Delivered, rejected (cancelled before anyone accepted it) or cancelled
 * (after it was accepted). Null while the order is still open.
 */
export function closedAs(order: StaffOrder): ClosedAs | null {
  if (order.status === 'DELIVERED') return 'delivered';
  if (order.status !== 'CANCELLED') return null;
  return order.cancelledFrom === 'PENDING' ? 'rejected' : 'cancelled';
}

/**
 * What "Prihvati" on a ticket does to one of its orders: accept one that
 * waits, or mark as seen one the venue accepted itself (AUTO). Null: nothing
 * this member of staff may do (the server decides; this only reads it).
 */
export function ticketStep(
  order: Pick<StaffOrder, 'status' | 'acknowledgedAt' | 'allowedTransitions'>,
): 'accept' | 'acknowledge' | null {
  if (order.status === 'PENDING') {
    return order.allowedTransitions.includes('CONFIRMED') ? 'accept' : null;
  }
  return isUnattended(order) ? 'acknowledge' : null;
}

/** One order of a ticket that "Prihvati" could not accept, and why. */
export interface TicketFailure {
  readonly orderId: string;
  readonly number: number;
  readonly error: unknown;
}

/**
 * "Prihvati" for a ticket (A-212 C, 9): each order on its own (its own
 * version, its own request), one after the other. A failure stops nothing and
 * undoes nothing: the others stay accepted. Returns the failures.
 */
export async function acceptTicket(
  orders: readonly StaffOrder[],
  step: (order: StaffOrder, kind: 'accept' | 'acknowledge') => Promise<unknown>,
): Promise<readonly TicketFailure[]> {
  const failures: TicketFailure[] = [];
  for (const order of orders) {
    const kind = ticketStep(order);
    if (kind === null) continue;
    try {
      await step(order, kind);
    } catch (error) {
      failures.push({ orderId: order.id, number: order.number, error });
    }
  }
  return failures;
}

/**
 * An order no member of staff has dealt with yet: waiting to be accepted
 * (MANUAL), or accepted by the venue itself and not yet seen (AUTO).
 */
export function isUnattended(order: Pick<StaffOrder, 'status' | 'acknowledgedAt'>): boolean {
  if (isTerminal(order.status)) return false;
  return order.status === 'PENDING' || order.acknowledgedAt === null;
}

/** How often a ticket that has waited too long sounds again (A-213, 10): every 2 minutes. */
export const ALARM_REPEAT_MS = 120_000;

/** What the board remembers of an open ticket's sound: when it last sounded as overdue. */
export interface TicketSound {
  readonly alarmedAt: number | null;
}

/** Open tickets (unattended orders by table) and their sound; null before the first load. */
export type SoundLedger = ReadonlyMap<string, TicketSound>;

/** Why a ticket sounds: it has just arrived, or it has waited too long. */
export interface TicketSoundCue {
  readonly tableId: string;
  readonly kind: 'new' | 'overdue';
}

/**
 * The board's sounds, ONCE PER TICKET (A-213, 10). A ticket is a table's
 * unattended orders; it opens with the first of them and closes when none is
 * left. It sounds:
 *
 * - once when it opens (another order joining it does not sound again);
 * - once when it has waited too long (any of its orders past the venue's
 *   threshold), then every ALARM_REPEAT_MS until it is dealt with.
 *
 * Tickets already open at the first complete load do not sound as new (they
 * are not "new" to the waiter who opens the board) but do as overdue.
 * Returns what sounds now and the ledger to keep.
 */
export function ticketSounds(
  ledger: SoundLedger | null,
  state: BoardState,
  now: number,
  alertSeconds: number,
): { readonly cues: readonly TicketSoundCue[]; readonly ledger: SoundLedger | null } {
  if (!state.loaded) return { cues: [], ledger };
  const open = new Map<string, boolean>(); // table -> overdue
  for (const order of state.orders.values()) {
    if (!isUnattended(order)) continue;
    const overdue = isAlarming(order, now, alertSeconds);
    open.set(order.table.id, (open.get(order.table.id) ?? false) || overdue);
  }
  const cues: TicketSoundCue[] = [];
  const next = new Map<string, TicketSound>();
  for (const [tableId, overdue] of open) {
    const known = ledger?.get(tableId);
    if (ledger !== null && known === undefined) cues.push({ tableId, kind: 'new' });
    let alarmedAt = known?.alarmedAt ?? null;
    if (overdue && (alarmedAt === null || now - alarmedAt >= ALARM_REPEAT_MS)) {
      cues.push({ tableId, kind: 'overdue' });
      alarmedAt = now;
    }
    next.set(tableId, { alarmedAt });
  }
  return { cues, ledger: next };
}

/** Unattended for at least the venue's alarm threshold: the alarm sounds. */
export function isAlarming(
  order: Pick<StaffOrder, 'status' | 'acknowledgedAt' | 'createdAt'>,
  now: number,
  alertSeconds: number,
): boolean {
  if (!isUnattended(order)) return false;
  const created = Date.parse(order.createdAt);
  if (Number.isNaN(created)) return true;
  return now - created >= alertSeconds * 1000;
}

export function alarmingOrders(
  state: BoardState,
  now: number,
  alertSeconds: number,
): readonly StaffOrder[] {
  return [...state.orders.values()]
    .filter((order) => isAlarming(order, now, alertSeconds))
    .sort(byCreated);
}

/** Whole minutes since the order was placed (never negative: clocks differ). */
export function minutesSince(iso: string, now: number): number {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return 0;
  return Math.max(0, Math.floor((now - at) / 60_000));
}
