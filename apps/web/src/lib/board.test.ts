import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_BOARD,
  FINISHED_SHOWN,
  alarmingOrders,
  arrivals,
  boardReducer,
  columns,
  isAlarming,
  isCurrent,
  isUnattended,
  minutesSince,
} from './board.ts';
import { order } from './testing/orders.ts';

describe('boardReducer', () => {
  it('never replaces a newer version with an older one', () => {
    const v2 = order({ version: 2, status: 'IN_PREPARATION' });
    const v1 = { ...v2, version: 1, status: 'CONFIRMED' as const };
    let state = boardReducer(EMPTY_BOARD, { type: 'upsert', order: v2 });
    state = boardReducer(state, { type: 'upsert', order: v1 });
    expect(state.orders.get(v2.id)).toBe(v2);
  });

  it('at the same version, the escalated copy wins and is never undone', () => {
    const plain = order({ version: 1, status: 'CONFIRMED' });
    const escalated = { ...plain, escalatedAt: '2026-10-10T18:02:00.000Z' };
    let state = boardReducer(EMPTY_BOARD, { type: 'upsert', order: plain });
    state = boardReducer(state, { type: 'upsert', order: escalated });
    expect(state.orders.get(plain.id)).toBe(escalated);
    state = boardReducer(state, { type: 'upsert', order: plain });
    expect(state.orders.get(plain.id)).toBe(escalated);
    state = boardReducer(state, { type: 'replace', orders: [plain] });
    expect(state.orders.get(plain.id)).toBe(escalated);
    expect(isCurrent(state, { id: plain.id, type: 'order.escalated', version: 1 })).toBe(true);
    expect(isCurrent(EMPTY_BOARD, { id: plain.id, type: 'order.created', version: 0 })).toBe(false);
  });

  it('the same version again changes nothing (same object, no re-render)', () => {
    const a = order({ version: 3 });
    const state = boardReducer(EMPTY_BOARD, { type: 'upsert', order: a });
    expect(boardReducer(state, { type: 'upsert', order: { ...a } })).toBe(state);
  });

  it('a reload replaces everything, but keeps a newer copy that arrived meanwhile', () => {
    const kept = order({ version: 4, status: 'READY' });
    const gone = order();
    let state = boardReducer(EMPTY_BOARD, { type: 'upsert', order: kept });
    state = boardReducer(state, { type: 'upsert', order: gone });
    const stale = { ...kept, version: 2, status: 'CONFIRMED' as const };
    const fresh = order();
    state = boardReducer(state, { type: 'replace', orders: [stale, fresh] });
    expect([...state.orders.keys()].sort()).toEqual([kept.id, fresh.id].sort());
    expect(state.orders.get(kept.id)).toBe(kept);
  });

  it('is "loaded" only after a complete load, and stays so', () => {
    expect(EMPTY_BOARD.loaded).toBe(false);
    let state = boardReducer(EMPTY_BOARD, { type: 'upsert', order: order() });
    expect(state.loaded).toBe(false);
    state = boardReducer(state, { type: 'replace', orders: [] });
    expect(state.loaded).toBe(true);
    expect(boardReducer(state, { type: 'upsert', order: order() }).loaded).toBe(true);
  });

  it('property: any delivery order of versions ends at the highest version', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 20 }), { minLength: 1, maxLength: 30 }),
        (versions) => {
          const base = order();
          let state = EMPTY_BOARD;
          for (const version of versions) {
            state = boardReducer(state, { type: 'upsert', order: { ...base, version } });
          }
          expect(state.orders.get(base.id)?.version).toBe(Math.max(...versions));
        },
      ),
    );
  });
});

describe('columns', () => {
  const now = Date.parse('2026-10-10T19:00:00.000Z');

  it('waiting and accepted orders, oldest first; finished newest first and capped', () => {
    const late = order({ createdAt: '2026-10-10T18:05:00.000Z' });
    const early = order({ createdAt: '2026-10-10T18:01:00.000Z' });
    // An older order further along is simply accepted here.
    const ready = order({
      status: 'READY',
      version: 3,
      acknowledgedAt: '2026-10-10T18:50:00.000Z',
      updatedAt: '2026-10-10T18:50:00.000Z',
    });
    const finished = Array.from({ length: FINISHED_SHOWN + 5 }, (_, n) =>
      order({
        status: n % 2 === 0 ? 'DELIVERED' : 'CANCELLED',
        updatedAt: new Date(Date.UTC(2026, 9, 10, 18, n)).toISOString(),
      }),
    );
    const state = boardReducer(EMPTY_BOARD, {
      type: 'replace',
      orders: [late, early, ready, ...finished],
    });
    const view = columns(state, now);
    expect(view.active.PENDING.map((o) => o.id)).toEqual([early.id, late.id]);
    expect(view.active.CONFIRMED).toEqual([ready]);
    expect(view.finished).toHaveLength(FINISHED_SHOWN);
    expect(view.finished[0]?.updatedAt).toBe(finished.at(-1)?.updatedAt);
  });

  it('an accepted order leaves by itself when its time is over; a waiting one never does', () => {
    const accepted = order({
      status: 'CONFIRMED',
      version: 1,
      acknowledgedAt: '2026-10-10T18:00:00.000Z',
      updatedAt: '2026-10-10T18:00:00.000Z',
    });
    const waiting = order({ createdAt: '2026-10-10T18:00:00.000Z' });
    const state = boardReducer(EMPTY_BOARD, { type: 'replace', orders: [accepted, waiting] });
    const at = (time: string) => columns(state, Date.parse(time)).active;
    expect(at('2026-10-10T18:15:00.000Z').CONFIRMED).toEqual([accepted]);
    expect(at('2026-10-10T18:15:00.001Z').CONFIRMED).toEqual([]);
    expect(at('2026-10-11T18:00:00.000Z').PENDING).toEqual([waiting]);
  });
});

describe('alarm', () => {
  const created = Date.parse('2026-10-10T18:00:00.000Z');

  it('a PENDING order alarms once it has waited the venue threshold', () => {
    const pending = order();
    expect(isAlarming(pending, created + 59_999, 60)).toBe(false);
    expect(isAlarming(pending, created + 60_000, 60)).toBe(true);
  });

  it('an order accepted automatically alarms until someone has seen it', () => {
    const auto = order({ status: 'CONFIRMED', version: 1, acknowledgedAt: null });
    expect(isUnattended(auto)).toBe(true);
    expect(isAlarming(auto, created + 120_000, 60)).toBe(true);
    const seen = { ...auto, acknowledgedAt: '2026-10-10T18:00:30.000Z' };
    expect(isAlarming(seen, created + 120_000, 60)).toBe(false);
  });

  it('finished orders never alarm', () => {
    for (const status of ['DELIVERED', 'CANCELLED'] as const) {
      expect(isAlarming(order({ status }), created + 10 ** 9, 60)).toBe(false);
    }
  });

  it('an unreadable timestamp alarms rather than hiding an order', () => {
    expect(isAlarming(order({ createdAt: 'nonsense' }), created, 60)).toBe(true);
  });

  it('lists the alarming orders oldest first', () => {
    const a = order({ createdAt: '2026-10-10T18:00:10.000Z' });
    const b = order({ createdAt: '2026-10-10T18:00:00.000Z' });
    const quiet = order({ status: 'IN_PREPARATION', acknowledgedAt: '2026-10-10T18:00:01.000Z' });
    const state = boardReducer(EMPTY_BOARD, { type: 'replace', orders: [a, b, quiet] });
    expect(alarmingOrders(state, created + 3_600_000, 60).map((o) => o.id)).toEqual([b.id, a.id]);
  });
});

describe('minutesSince', () => {
  it('whole minutes, never negative', () => {
    const at = '2026-10-10T18:00:00.000Z';
    expect(minutesSince(at, Date.parse(at) + 59_000)).toBe(0);
    expect(minutesSince(at, Date.parse(at) + 125_000)).toBe(2);
    expect(minutesSince(at, Date.parse(at) - 60_000)).toBe(0);
    expect(minutesSince('bad', 0)).toBe(0);
  });
});

describe('arrivals: the chime of a new order (A-212)', () => {
  const loaded = (...orders: ReturnType<typeof order>[]) =>
    boardReducer(EMPTY_BOARD, { type: 'replace', orders });

  it('nothing before the first complete load, and nothing FOR it', () => {
    const waiting = order();
    expect(arrivals(null, EMPTY_BOARD)).toEqual({ fresh: [], seen: null });
    const first = arrivals(null, loaded(waiting));
    expect(first.fresh).toEqual([]);
    expect(first.seen?.has(waiting.id)).toBe(true);
  });

  it('a new unattended order chimes once; the same order again does not', () => {
    const old = order();
    const seen = arrivals(null, loaded(old)).seen;
    const incoming = order();
    const state = boardReducer(loaded(old), { type: 'upsert', order: incoming });
    const next = arrivals(seen, state);
    expect(next.fresh).toEqual([incoming.id]);
    const accepted = { ...incoming, version: 1, status: 'CONFIRMED' as const, acknowledgedAt: 'x' };
    expect(
      arrivals(next.seen, boardReducer(state, { type: 'upsert', order: accepted })).fresh,
    ).toEqual([]);
  });

  it('an order that arrives already dealt with (cancelled, acknowledged) does not chime', () => {
    const seen = arrivals(null, loaded()).seen;
    const cancelled = order({ status: 'CANCELLED', allowedTransitions: [] });
    const seenBySomeone = order({
      status: 'CONFIRMED',
      acknowledgedAt: '2026-10-10T18:00:10.000Z',
    });
    expect(arrivals(seen, loaded(cancelled, seenBySomeone)).fresh).toEqual([]);
  });

  it('two new orders in one reload (after a reconnect) are both named', () => {
    const seen = arrivals(null, loaded()).seen;
    const a = order();
    const b = order();
    expect(arrivals(seen, loaded(a, b)).fresh).toEqual([a.id, b.id]);
  });
});
