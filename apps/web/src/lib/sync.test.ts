import { describe, expect, it } from 'vitest';
import type { EventPage, RealtimeEvent, StaffOrder } from './api.ts';
import { BoardStore } from './board-store.ts';
import { MAX_SINGLE_FETCHES, OrdersSync, type SyncSource } from './sync.ts';
import { order } from './testing/orders.ts';

/** A fake server: orders with versions and the venue's event log. */
class FakeServer implements SyncSource {
  readonly data = new Map<string, StaffOrder>();
  readonly log: RealtimeEvent[] = [];
  /** Events up to this seq were cleaned up (catch-up before it answers `reset`). */
  oldestKept = 0;
  pageSize = 50;
  calls = { events: 0, orders: 0, order: 0 };

  put(o: StaffOrder): RealtimeEvent {
    this.data.set(o.id, o);
    const event: RealtimeEvent = {
      type: o.version === 0 ? 'order.created' : 'order.confirmed',
      id: o.id,
      version: o.version,
      seq: this.log.length + 1,
    };
    this.log.push(event);
    return event;
  }

  get lastSeq(): number {
    return this.log.length;
  }

  events(after: number | null): Promise<EventPage> {
    this.calls.events += 1;
    if (after === null)
      return Promise.resolve({ events: [], lastSeq: this.lastSeq, hasMore: false, reset: false });
    if (after < this.oldestKept)
      return Promise.resolve({ events: [], lastSeq: this.lastSeq, hasMore: false, reset: true });
    const events = this.log.filter((e) => e.seq > after).slice(0, this.pageSize);
    const last = events.at(-1)?.seq ?? after;
    // As the real API: lastSeq is the venue's latest seq, whatever the page.
    return Promise.resolve({
      events,
      lastSeq: this.lastSeq,
      hasMore: last < this.lastSeq,
      reset: false,
    });
  }

  orders(): Promise<readonly StaffOrder[]> {
    this.calls.orders += 1;
    return Promise.resolve([...this.data.values()]);
  }

  order(orderId: string): Promise<StaffOrder | null> {
    this.calls.order += 1;
    return Promise.resolve(this.data.get(orderId) ?? null);
  }
}

function setup() {
  const server = new FakeServer();
  const store = new BoardStore();
  const sync = new OrdersSync(server, store);
  const versions = () =>
    Object.fromEntries([...store.getSnapshot().orders.values()].map((o) => [o.id, o.version]));
  return { server, store, sync, versions };
}

describe('OrdersSync', () => {
  it('loads everything and remembers where the event log stood', async () => {
    const { server, sync, versions } = setup();
    const a = order();
    server.put(a);
    await sync.reload();
    expect(versions()).toEqual({ [a.id]: 0 });
    expect(sync.seq).toBe(1);
  });

  it('an event fetches the order once; an old or repeated event fetches nothing', async () => {
    const { server, sync, versions } = setup();
    await sync.reload();
    const a = order();
    const created = server.put(a);
    await sync.onEvent(created);
    expect(versions()).toEqual({ [a.id]: 0 });
    const calls = server.calls.order;
    await sync.onEvent(created);
    expect(server.calls.order).toBe(calls);
    expect(sync.seq).toBe(1);
  });

  it('an event about something other than an order fetches no order (live and in catch-up)', async () => {
    const { server, sync } = setup();
    await sync.reload();
    const event: RealtimeEvent = {
      type: 'floor_plan.changed',
      id: '0192f000-0000-7000-8000-00000000abcd',
      version: 3,
      seq: 1,
    };
    server.log.push(event);
    const calls = server.calls.order;
    await sync.onEvent(event);
    expect(sync.seq).toBe(1);

    const later = { ...event, seq: 2 };
    server.log.push(later);
    await sync.catchUp();
    expect(sync.seq).toBe(2);
    expect(server.calls.order).toBe(calls);
    expect(server.calls.orders).toBe(1);
  });

  it('an escalation keeps the version but still refreshes the order (live and in catch-up)', async () => {
    const { server, sync, store } = setup();
    const a = order();
    server.put(a);
    await sync.reload();
    server.data.set(a.id, { ...a, escalatedAt: '2026-10-10T18:01:00.000Z' });
    const escalated: RealtimeEvent = {
      type: 'order.escalated',
      id: a.id,
      version: 0,
      seq: server.log.length + 1,
    };
    server.log.push(escalated);
    await sync.onEvent(escalated);
    expect(store.getSnapshot().orders.get(a.id)?.escalatedAt).not.toBeNull();

    // The same through a catch-up, behind a later event of another order.
    const second = setup();
    const b = order();
    second.server.put(b);
    await second.sync.reload();
    second.server.data.set(b.id, { ...b, escalatedAt: '2026-10-10T18:01:00.000Z' });
    second.server.log.push({
      type: 'order.escalated',
      id: b.id,
      version: 0,
      seq: second.server.log.length + 1,
    });
    second.server.put(order());
    await second.sync.catchUp();
    expect(second.store.getSnapshot().orders.get(b.id)?.escalatedAt).not.toBeNull();
  });

  it('a gap in the sequence is caught up from the log, not guessed', async () => {
    const { server, sync, versions } = setup();
    await sync.reload();
    const a = order();
    const b = order();
    server.put(a); // seq 1: missed
    server.put({ ...a, version: 1, status: 'CONFIRMED' }); // seq 2: missed
    const third = server.put(b); // seq 3: arrives
    await sync.onEvent(third);
    expect(versions()).toEqual({ [a.id]: 1, [b.id]: 0 });
    expect(sync.seq).toBe(3);
  });

  it('catch-up after a reconnect reads every page and fetches each changed order once', async () => {
    const { server, sync, versions } = setup();
    await sync.reload();
    server.pageSize = 2;
    const a = order();
    for (let version = 0; version < 4; version += 1) server.put({ ...a, version });
    const b = order();
    server.put(b);
    const before = server.calls.order;
    await sync.catchUp();
    expect(versions()).toEqual({ [a.id]: 3, [b.id]: 0 });
    expect(server.calls.order - before).toBe(2);
    expect(sync.seq).toBe(5);
  });

  it('catch-up over several pages, with few orders changed, reaches the end without a reload', async () => {
    const { server, sync, versions } = setup();
    await sync.reload();
    server.pageSize = 3;
    const a = order();
    const b = order();
    // 11 events, only 3 orders: no reload threshold is reached.
    for (let version = 0; version < 5; version += 1) {
      server.put({ ...a, version });
      server.put({ ...b, version });
    }
    // A new order announced only on the last page.
    const late = order();
    server.put(late);
    const reloads = server.calls.orders;
    await sync.catchUp();
    expect(versions()).toEqual({ [a.id]: 4, [b.id]: 4, [late.id]: 0 });
    expect(server.calls.orders).toBe(reloads);
    expect(sync.seq).toBe(11);
  });

  it('a cleaned-up history (reset) means a full reload', async () => {
    const { server, sync } = setup();
    server.put(order());
    await sync.reload();
    for (let n = 0; n < 3; n += 1) server.put(order());
    server.oldestKept = 3;
    const reloads = server.calls.orders;
    await sync.catchUp();
    expect(server.calls.orders).toBe(reloads + 1);
    expect(sync.seq).toBe(4);
  });

  it('too many changed orders: one reload instead of a fetch each', async () => {
    const { server, sync, versions } = setup();
    await sync.reload();
    for (let n = 0; n <= MAX_SINGLE_FETCHES; n += 1) server.put(order());
    const before = { ...server.calls };
    await sync.catchUp();
    expect(server.calls.orders).toBe(before.orders + 1);
    expect(server.calls.order).toBe(before.order);
    expect(Object.keys(versions())).toHaveLength(MAX_SINGLE_FETCHES + 1);
  });

  it('steps never overlap: an event during a reload is applied after it', async () => {
    const { server, sync, versions } = setup();
    const a = order();
    server.put(a);
    const reloading = sync.reload();
    const update = server.put({ ...a, version: 1, status: 'CONFIRMED' });
    const applying = sync.onEvent(update);
    await Promise.all([reloading, applying]);
    expect(versions()).toEqual({ [a.id]: 1 });
  });

  it('a failed step does not stop the next one', async () => {
    const { server, sync, versions } = setup();
    const failing = new OrdersSync(
      {
        events: () => Promise.reject(new Error('offline')),
        orders: () => server.orders(),
        order: (id) => server.order(id),
      },
      new BoardStore(),
    );
    await expect(failing.reload()).rejects.toThrow('offline');
    const a = order();
    server.put(a);
    await sync.reload();
    expect(versions()).toEqual({ [a.id]: 0 });
  });

  it('after stop() nothing is applied any more', async () => {
    const { server, sync, versions } = setup();
    server.put(order());
    sync.stop();
    await sync.reload();
    expect(versions()).toEqual({});
  });

  it('refetch takes what the server has now, whatever the board holds', async () => {
    const { server, sync, store } = setup();
    const a = order();
    server.put(a);
    await sync.reload();
    server.data.set(a.id, { ...a, version: 1, status: 'CANCELLED' });
    await sync.refetch(a.id);
    expect(store.getSnapshot().orders.get(a.id)?.status).toBe('CANCELLED');
  });
});

describe('OrdersSync and what is not an order', () => {
  it('tells of a floor plan change once, live or caught up, and of every reload', async () => {
    const server = new FakeServer();
    const store = new BoardStore();
    const heard: string[] = [];
    const sync = new OrdersSync(server, store, {
      other: (event) => heard.push(`${event.type}@${String(event.seq)}`),
      reloaded: () => heard.push('reload'),
    });
    await sync.reload();
    expect(heard).toEqual(['reload']);

    const plan = (): RealtimeEvent => {
      const event: RealtimeEvent = {
        type: 'floor_plan.changed',
        id: '0192f000-0000-7000-8000-00000000aaaa',
        version: server.lastSeq,
        seq: server.lastSeq + 1,
      };
      server.log.push(event);
      return event;
    };
    // Live.
    await sync.onEvent(plan());
    // Missed, then found by the catch-up (and the live copy arriving late is not told again).
    const missed = plan();
    server.put(order());
    await sync.catchUp();
    await sync.onEvent(missed);
    expect(heard).toEqual(['reload', 'floor_plan.changed@1', 'floor_plan.changed@2']);
    expect(server.calls.order).toBe(1);
  });
});
