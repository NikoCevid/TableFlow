import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_BOARD,
  acceptTicket,
  alarmingOrders,
  boardReducer,
  closedAs,
  columns,
  isAlarming,
  isCurrent,
  isUnattended,
  minutesSince,
  ticketSounds,
  ticketStep,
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
  const T = (n: number) => `0192f000-0000-7000-8000-${String(n).padStart(12, '0')}`;
  const table = (n: number) => ({ id: T(n), number: String(n), name: null });

  it('one ticket per table for what nobody has dealt with; accepted per table; oldest first', () => {
    const late = order({ table: table(1), createdAt: '2026-10-10T18:05:00.000Z' });
    const early = order({ table: table(1), createdAt: '2026-10-10T18:01:00.000Z' });
    const other = order({ table: table(2), createdAt: '2026-10-10T18:03:00.000Z' });
    // Accepted by the venue itself and not seen yet: on the ticket too.
    const unseen = order({
      table: table(2),
      status: 'CONFIRMED',
      version: 1,
      createdAt: '2026-10-10T18:04:00.000Z',
    });
    // An older order further along is simply accepted here.
    const ready = order({
      table: table(3),
      status: 'READY',
      version: 3,
      acknowledgedAt: '2026-10-10T18:50:00.000Z',
      updatedAt: '2026-10-10T18:50:00.000Z',
    });
    const state = boardReducer(EMPTY_BOARD, {
      type: 'replace',
      orders: [late, other, ready, early, unseen],
    });
    const view = columns(state, '2026-10-10');
    expect(view.tickets.map((group) => [group.number, group.orders.map((o) => o.id)])).toEqual([
      ['1', [early.id, late.id]],
      ['2', [other.id, unseen.id]],
    ]);
    expect(view.accepted.map((group) => [group.number, group.orders])).toEqual([['3', [ready]]]);
    expect(view.pendingCount).toBe(3);
    expect(view.acceptedCount).toBe(1);
  });

  it('an accepted order stays however old: there is no time limit any more (A-212 C)', () => {
    const accepted = order({
      status: 'CONFIRMED',
      version: 1,
      acknowledgedAt: '2026-10-01T18:00:00.000Z',
      updatedAt: '2026-10-01T18:00:00.000Z',
    });
    const state = boardReducer(EMPTY_BOARD, { type: 'replace', orders: [accepted] });
    expect(columns(state, '2026-10-10').accepted.flatMap((group) => group.orders)).toEqual([
      accepted,
    ]);
  });

  it('"Završeno" is today: every delivered and cancelled order, newest change first, all of them', () => {
    const finished = Array.from({ length: 30 }, (_, n) =>
      order({
        status: n % 2 === 0 ? 'DELIVERED' : 'CANCELLED',
        updatedAt: new Date(Date.UTC(2026, 9, 10, 18, n)).toISOString(),
      }),
    );
    const yesterday = order({ status: 'DELIVERED', businessDate: '2026-10-09' });
    const state = boardReducer(EMPTY_BOARD, {
      type: 'replace',
      orders: [...finished, yesterday],
    });
    const view = columns(state, '2026-10-10');
    expect(view.finished).toHaveLength(30);
    expect(view.finished[0]?.updatedAt).toBe(finished.at(-1)?.updatedAt);
    expect(view.finished).not.toContain(yesterday);
    // Before the venue's day is known: whatever the board has.
    expect(columns(state, null).finished).toHaveLength(31);
    expect(view.tickets).toEqual([]);
  });
});

describe('"Završeno": how an order ended', () => {
  it('delivered, rejected before it was accepted, cancelled after; open orders are not closed', () => {
    expect(closedAs(order({ status: 'DELIVERED' }))).toBe('delivered');
    expect(closedAs(order({ status: 'CANCELLED', cancelledFrom: 'PENDING' }))).toBe('rejected');
    for (const from of ['CONFIRMED', 'IN_PREPARATION', 'READY'] as const) {
      expect(closedAs(order({ status: 'CANCELLED', cancelledFrom: from }))).toBe('cancelled');
    }
    // Delivered first; rejected and cancelled together, folded under them.
    const delivered = order({ status: 'DELIVERED' });
    const rejected = order({ status: 'CANCELLED', cancelledFrom: 'PENDING' });
    const cancelled = order({ status: 'CANCELLED', cancelledFrom: 'CONFIRMED' });
    const view = columns(
      boardReducer(EMPTY_BOARD, { type: 'replace', orders: [delivered, rejected, cancelled] }),
      null,
    );
    expect(view.finished).toHaveLength(3);
    expect(view.finishedDelivered).toEqual([delivered]);
    expect(view.finishedOther).toHaveLength(2);
    expect(view.finishedOther).toEqual(expect.arrayContaining([rejected, cancelled]));
    // No history to tell (it should not happen): not called a rejection.
    expect(closedAs(order({ status: 'CANCELLED', cancelledFrom: null }))).toBe('cancelled');
    for (const status of ['PENDING', 'CONFIRMED', 'IN_PREPARATION', 'READY'] as const) {
      expect(closedAs(order({ status }))).toBeNull();
    }
  });
});

describe('"Prihvati" on a ticket (A-212 C, 9)', () => {
  it('accepts a waiting order, marks as seen one the venue accepted, skips what it may not', () => {
    expect(ticketStep(order())).toBe('accept');
    expect(ticketStep(order({ allowedTransitions: ['CANCELLED'] }))).toBeNull();
    expect(ticketStep(order({ status: 'CONFIRMED', version: 1 }))).toBe('acknowledge');
    expect(
      ticketStep(order({ status: 'CONFIRMED', acknowledgedAt: '2026-10-10T18:01:00.000Z' })),
    ).toBeNull();
  });

  it('each order on its own; one that fails is named, the others stay accepted', async () => {
    const first = order();
    const failing = order();
    const unseen = order({ status: 'CONFIRMED', version: 1 });
    const done: string[] = [];
    const conflict = new Error('VERSION_CONFLICT');
    const failures = await acceptTicket([first, failing, unseen], (o, kind) => {
      if (o === failing) return Promise.reject(conflict);
      done.push(`${String(o.number)}:${kind}`);
      return Promise.resolve();
    });
    expect(done).toEqual([
      `${String(first.number)}:accept`,
      `${String(unseen.number)}:acknowledge`,
    ]);
    expect(failures).toEqual([{ orderId: failing.id, number: failing.number, error: conflict }]);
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

describe('ticketSounds: once per ticket (A-213, 10)', () => {
  const loaded = (...orders: ReturnType<typeof order>[]) =>
    boardReducer(EMPTY_BOARD, { type: 'replace', orders });
  const at = (minutes: number) => Date.parse('2026-10-10T18:00:00.000Z') + minutes * 60_000;
  const table = (id: string) => ({ id, number: id, name: null });
  const ALERT = 60;

  it('nothing before the first complete load; what is open at it is not new', () => {
    expect(ticketSounds(null, EMPTY_BOARD, at(0), ALERT)).toEqual({ cues: [], ledger: null });
    const first = ticketSounds(null, loaded(order()), at(0), ALERT);
    expect(first.cues).toEqual([]);
    expect(first.ledger?.size).toBe(1);
  });

  it('a new ticket sounds once; another order of the same table does not sound again', () => {
    let { ledger } = ticketSounds(null, loaded(), at(0), ALERT);
    const a = order({ table: table('t1') });
    let step = ticketSounds(ledger, loaded(a), at(0), ALERT);
    expect(step.cues).toEqual([{ tableId: 't1', kind: 'new' }]);
    ledger = step.ledger;
    step = ticketSounds(ledger, loaded(a, order({ table: table('t1') })), at(0), ALERT);
    expect(step.cues).toEqual([]);
    // Another table is another ticket.
    step = ticketSounds(step.ledger, loaded(a, order({ table: table('t2') })), at(0), ALERT);
    expect(step.cues).toEqual([{ tableId: 't2', kind: 'new' }]);
  });

  it('overdue: once at the threshold, then every 2 minutes until it is dealt with', () => {
    const a = order({ table: table('t1') });
    let { ledger } = ticketSounds(null, loaded(), at(0), ALERT);
    const cuesAt = (minutes: number, state = loaded(a)) => {
      const step = ticketSounds(ledger, state, at(minutes), ALERT);
      ledger = step.ledger;
      return step.cues.map((cue) => cue.kind);
    };
    expect(cuesAt(0)).toEqual(['new']);
    expect(cuesAt(0.5)).toEqual([]);
    expect(cuesAt(1)).toEqual(['overdue']);
    expect(cuesAt(2)).toEqual([]);
    expect(cuesAt(2.9)).toEqual([]);
    expect(cuesAt(3)).toEqual(['overdue']);
    expect(cuesAt(5)).toEqual(['overdue']);
    // Accepted: the ticket closes and is silent.
    const accepted = { ...a, version: 1, status: 'CONFIRMED' as const, acknowledgedAt: 'x' };
    expect(cuesAt(7, loaded(accepted))).toEqual([]);
    expect(ledger?.size).toBe(0);
    // The same table orders again: a new ticket.
    expect(
      cuesAt(
        8,
        loaded(accepted, order({ table: table('t1'), createdAt: new Date(at(8)).toISOString() })),
      ),
    ).toEqual(['new']);
  });

  it('a ticket already overdue when the board opens sounds as overdue at once', () => {
    expect(ticketSounds(null, loaded(order()), at(5), ALERT).cues).toEqual([
      { tableId: '0192f000-0000-7000-8000-ffffffffffff', kind: 'overdue' },
    ]);
  });
});
