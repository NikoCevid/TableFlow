import { isAcceptedStatus, isOnBoard, isTerminal } from '@tableflow/shared';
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

/** How many finished orders the dashboard keeps showing. */
export const FINISHED_SHOWN = 20;

export interface BoardColumns {
  /** Oldest first: the order waiting longest is on top. */
  readonly active: Readonly<Record<ActiveColumn, readonly StaffOrder[]>>;
  /** Delivered and cancelled, newest change first. */
  readonly finished: readonly StaffOrder[];
}

const byCreated = (a: StaffOrder, b: StaffOrder) =>
  a.createdAt === b.createdAt ? a.number - b.number : a.createdAt < b.createdAt ? -1 : 1;
const byUpdatedDesc = (a: StaffOrder, b: StaffOrder) =>
  a.updatedAt === b.updatedAt ? b.number - a.number : a.updatedAt < b.updatedAt ? 1 : -1;

/**
 * What the board shows at `now`. An accepted order leaves by itself when its
 * time is over (ACCEPTED_VISIBLE_MINUTES): nobody has to clear it.
 */
export function columns(state: BoardState, now: number): BoardColumns {
  const active: Record<ActiveColumn, StaffOrder[]> = { PENDING: [], CONFIRMED: [] };
  const finished: StaffOrder[] = [];
  for (const order of state.orders.values()) {
    if (isTerminal(order.status)) finished.push(order);
    else if (isOnBoard(order, now))
      active[order.status === 'PENDING' ? 'PENDING' : 'CONFIRMED'].push(order);
  }
  for (const column of ACTIVE_COLUMNS) active[column].sort(byCreated);
  finished.sort(byUpdatedDesc);
  return { active, finished: finished.slice(0, FINISHED_SHOWN) };
}

/**
 * An order no member of staff has dealt with yet: waiting to be accepted
 * (MANUAL), or accepted by the venue itself and not yet seen (AUTO).
 */
export function isUnattended(order: Pick<StaffOrder, 'status' | 'acknowledgedAt'>): boolean {
  if (isTerminal(order.status)) return false;
  return order.status === 'PENDING' || order.acknowledgedAt === null;
}

/**
 * Orders that have just arrived (A-212): unattended ones the board did not
 * know before. `seen` holds every id the board has had; null until the first
 * complete load, which only fills it (what is already there when the board
 * opens is not "new"). Returns the ids to chime for and what is seen now.
 */
export function arrivals(
  seen: ReadonlySet<string> | null,
  state: BoardState,
): { readonly fresh: readonly string[]; readonly seen: ReadonlySet<string> | null } {
  if (!state.loaded) return { fresh: [], seen };
  const ids = new Set(seen ?? []);
  const fresh: string[] = [];
  for (const order of state.orders.values()) {
    if (ids.has(order.id)) continue;
    ids.add(order.id);
    if (seen !== null && isUnattended(order)) fresh.push(order.id);
  }
  return { fresh, seen: ids };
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
