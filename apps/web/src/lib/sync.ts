import type { EventPage, RealtimeEvent, StaffOrder } from './api.ts';

/**
 * Keeps the dashboard in step with the server.
 *
 * Realtime events only say "order X is now at version V" (with the venue's
 * event sequence number). The order itself is always fetched over REST, which
 * authorises the read again. The sequence number lets a client that was away
 * ask for exactly what it missed (`GET /events?after=seq`).
 *
 * - `reload()`: remember the current seq, load the orders, then catch up from
 *   that seq. Whatever happened while the lists were loading is caught up.
 * - `onEvent(e)`: fetch the order if the event is newer than what we have.
 * - `catchUp()`: after a reconnect, on a timer and when the page becomes
 *   visible again. A history that was cleaned up (`reset`) or too much to
 *   fetch one by one means a full reload.
 *
 * Every step is serialised: two catch-ups never run at once.
 */
export interface SyncSource {
  /** The venue's events after `after` (or only `lastSeq` when `after` is null). */
  events(after: number | null): Promise<EventPage>;
  /** The orders the dashboard shows: every active one and the latest finished ones. */
  orders(): Promise<readonly StaffOrder[]>;
  order(orderId: string): Promise<StaffOrder | null>;
}

export interface SyncSink {
  replace(orders: readonly StaffOrder[]): void;
  upsert(order: StaffOrder): void;
  /**
   * Whether the board already shows what the event announces. Usually a
   * matter of version; an escalation does not change the order's version, so
   * it is current only once the board's copy is marked as escalated.
   */
  isCurrent(event: Pick<RealtimeEvent, 'id' | 'type' | 'version'>): boolean;
}

/**
 * Told of what is not an order: a venue event such as `floor_plan.changed` or
 * `product.availability_changed` (live or found while catching up, once each),
 * and every full reload (whatever was missed, read it again).
 */
export interface SyncListener {
  other?(event: RealtimeEvent): void;
  reloaded?(): void;
}

/** Events that annotate an order without changing its version. */
export const SAME_VERSION_EVENTS: ReadonlySet<RealtimeEvent['type']> = new Set(['order.escalated']);

/** Above this many changed orders a full reload is cheaper than one fetch each. */
export const MAX_SINGLE_FETCHES = 25;
/** Event pages read in one catch-up before giving up and reloading. */
export const MAX_EVENT_PAGES = 10;

export class OrdersSync {
  private lastSeq: number | null = null;
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly source: SyncSource,
    private readonly sink: SyncSink,
    private readonly listener: SyncListener = {},
  ) {}

  /** The highest event sequence number applied (null before the first load). */
  get seq(): number | null {
    return this.lastSeq;
  }

  stop(): void {
    this.stopped = true;
  }

  reload(): Promise<void> {
    return this.enqueue(() => this.doReload());
  }

  catchUp(): Promise<void> {
    return this.enqueue(async () => {
      if (this.lastSeq === null) await this.doReload();
      else await this.doCatchUp(this.lastSeq);
    });
  }

  onEvent(event: RealtimeEvent): Promise<void> {
    return this.enqueue(async () => {
      if (this.lastSeq === null) return; // the first load will see it
      if (event.seq > this.lastSeq + 1) {
        // Something was missed in between: catch up, which includes this one.
        await this.doCatchUp(this.lastSeq);
        return;
      }
      if (event.seq <= this.lastSeq) return; // seen already (a catch-up got it)
      if (!event.type.startsWith('order.')) this.listener.other?.(event);
      await this.fetchIfNewer([event]);
      this.lastSeq = event.seq;
    });
  }

  /** Fetches one order again, whatever version the board has (after a refused change). */
  refetch(orderId: string): Promise<void> {
    return this.enqueue(async () => {
      const order = await this.source.order(orderId);
      if (order !== null && !this.stopped) this.sink.upsert(order);
    });
  }

  private enqueue(step: () => Promise<void>): Promise<void> {
    const next = this.queue.then(async () => {
      if (!this.stopped) await step();
    });
    // A failed step does not block the next one; the caller still sees the failure.
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async doReload(): Promise<void> {
    const { lastSeq } = await this.source.events(null);
    const orders = await this.source.orders();
    if (this.stopped) return;
    this.sink.replace(orders);
    this.listener.reloaded?.();
    await this.doCatchUp(lastSeq);
  }

  private async doCatchUp(after: number): Promise<void> {
    let cursor = after;
    // Per order: the newest version announced, and whether it was escalated.
    const latest = new Map<string, RealtimeEvent>();
    const others: RealtimeEvent[] = [];
    for (let page = 0; ; page += 1) {
      if (page >= MAX_EVENT_PAGES) {
        await this.doReload();
        return;
      }
      const result = await this.source.events(cursor);
      if (result.reset) {
        // The events after `cursor` are no longer kept: start from scratch.
        await this.doReload();
        return;
      }
      for (const event of result.events) {
        if (!event.type.startsWith('order.')) {
          others.push(event);
          continue;
        }
        const seen = latest.get(event.id);
        const escalated =
          SAME_VERSION_EVENTS.has(event.type) ||
          (seen !== undefined && SAME_VERSION_EVENTS.has(seen.type));
        const newest = seen === undefined || event.version > seen.version ? event : seen;
        latest.set(event.id, escalated ? { ...newest, type: 'order.escalated' } : newest);
      }
      if (!result.hasMore) {
        // The last page: the venue's latest seq is where we now stand.
        cursor = Math.max(cursor, result.lastSeq);
        break;
      }
      // More pages: `lastSeq` is the venue's LATEST seq, not this page's end.
      // Continue after the last event of this page.
      const last = result.events.at(-1)?.seq;
      if (last === undefined || last <= cursor) {
        await this.doReload(); // a page that cannot move us forward
        return;
      }
      cursor = last;
    }
    const wanted = [...latest.values()].filter((event) => !this.sink.isCurrent(event));
    if (wanted.length > MAX_SINGLE_FETCHES) {
      await this.doReload();
      return;
    }
    for (const event of others) this.listener.other?.(event);
    await this.fetchIfNewer(wanted);
    this.lastSeq = Math.max(this.lastSeq ?? 0, cursor);
  }

  private async fetchIfNewer(events: readonly RealtimeEvent[]): Promise<void> {
    for (const event of events) {
      if (!event.type.startsWith('order.') || this.sink.isCurrent(event)) continue;
      const order = await this.source.order(event.id);
      if (this.stopped) return;
      if (order !== null) this.sink.upsert(order);
    }
  }
}
