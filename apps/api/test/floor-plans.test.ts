import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { uuidv7 } from '@tableflow/shared';
import { EMPTY_FLOOR_PLAN_DOCUMENT, FLOOR_PLAN_LIMITS } from '@tableflow/validation';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTable,
  createTestApp,
  createUser,
  createVenue,
  placeOrder,
  scan,
  seatGuest,
  signIn,
  tokenOfQrUrl,
} from './support/harness.ts';

let t: TestApp;
let platform: supertest.Agent;
let platformId: string;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({ database: 'floor_plans' });
  const admin = await createUser(t, 'admin@example.test', 'Admin', { platformAdmin: true });
  platformId = admin.id;
  platform = await signIn(t, admin.email);
});

afterAll(async () => {
  await t.close();
});

interface Scene {
  readonly venue: VenueWithUsers;
  readonly owner: supertest.Agent;
  readonly waiter: supertest.Agent;
  readonly base: string;
  readonly plan: (name?: string) => Promise<{ id: string; version: number }>;
  readonly tableFor: (number?: string) => Promise<string>;
  readonly save: (planId: string, version: number, elements: readonly unknown[]) => supertest.Test;
  readonly act: (
    planId: string,
    action: 'unlock' | 'publish' | 'discard-draft',
    version: number,
  ) => supertest.Test;
  /** Creates a plan with one table on it and publishes it. */
  readonly published: (tableId: string, name?: string) => Promise<{ id: string; version: number }>;
}

async function scene(): Promise<Scene> {
  counter += 1;
  const venue = await createVenue(t, `Floor${String(counter)}`);
  const base = `${API}/platform/venues/${venue.venueId}/floor-plans`;
  const owner = await signIn(t, venue.owner.email);
  const waiter = await signIn(t, venue.waiter.email);
  const s: Scene = {
    venue,
    owner,
    waiter,
    base,
    async plan(name = `Prostor ${uuidv7()}`) {
      const response = await platform.post(base).set(browser).send({ name });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return { id: response.body.id as string, version: response.body.version as number };
    },
    async tableFor(number = `P${uuidv7().slice(-8)}`) {
      const response = await platform.post(`${base}/tables`).set(browser).send({ number });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return response.body.table.id as string;
    },
    save: (planId, version, elements) =>
      platform
        .put(`${base}/${planId}/draft`)
        .set(browser)
        .set('If-Match', `"${String(version)}"`)
        .send({ ...EMPTY_FLOOR_PLAN_DOCUMENT, elements }),
    act: (planId, action, version) =>
      platform
        .post(`${base}/${planId}/${action}`)
        .set(browser)
        .set('If-Match', `"${String(version)}"`),
    async published(tableId, name) {
      const plan = await s.plan(name);
      const saved = await s.save(plan.id, plan.version, [tableElement(tableId)]);
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      const done = await s.act(plan.id, 'publish', saved.body.version as number);
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      return { id: plan.id, version: done.body.plan.version as number };
    },
  };
  return s;
}

const tableElement = (tableId: string, x = 100) => ({
  id: uuidv7(),
  type: 'table',
  shape: 'round',
  tableId,
  x,
  y: 100,
  w: 80,
  h: 80,
  rotation: 0,
});

const audit = async (planId: string) =>
  (
    await t.db.owner.query<{
      action: string;
      actor_type: string;
      actor_user_id: string;
      before: unknown;
      after: unknown;
    }>(
      `SELECT action, actor_type, actor_user_id, before, after FROM audit_logs
        WHERE entity_type = 'floor_plan' AND entity_id = $1 ORDER BY created_at, id`,
      [planId],
    )
  ).rows;

const staffView = async (s: Scene, agent: supertest.Agent = s.waiter) => {
  const response = await agent.get(`${API}/venues/${s.venue.venueId}/floor-plans`);
  expect(response.status).toBe(200);
  return response.body as {
    plans: {
      id: string;
      name: string;
      publishedNumber: number;
      document: { elements: { tableId?: string; x: number }[] };
    }[];
    tables: { id: string; number: string }[];
  };
};

describe('the life of a floor plan', () => {
  it('starts unlocked and empty, and staff see nothing until it is published', async () => {
    const s = await scene();
    const created = await platform.post(s.base).set(browser).send({ name: 'Unutra' });
    expect(created.status).toBe(201);
    expect(created.headers.etag).toBe('"0"');
    expect(created.body).toMatchObject({
      name: 'Unutra',
      state: 'UNLOCKED',
      publishedNumber: null,
      hasDraft: true,
      draft: EMPTY_FLOOR_PLAN_DOCUMENT,
      published: null,
    });
    expect(await staffView(s)).toEqual({ plans: [], tables: [] });
    expect((await audit(created.body.id as string))[0]).toMatchObject({
      action: 'floor_plan.created',
      actor_type: 'PLATFORM',
      actor_user_id: platformId,
    });
  });

  it('publishing makes the draft what staff see, and fixes the layout', async () => {
    const s = await scene();
    const tableId = await s.tableFor('7');
    const plan = await s.plan('Unutra');
    const saved = await s.save(plan.id, plan.version, [tableElement(tableId)]);
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ changed: true, version: 1 });
    expect(saved.headers.etag).toBe('"1"');
    expect(await staffView(s)).toEqual({ plans: [], tables: [] });

    const published = await s.act(plan.id, 'publish', 1);
    expect(published.status).toBe(200);
    expect(published.body).toMatchObject({
      changed: true,
      plan: { state: 'LOCKED', publishedNumber: 1, hasDraft: false, draft: null, version: 2 },
    });

    const view = await staffView(s);
    expect(view.plans).toHaveLength(1);
    expect(view.plans[0]).toMatchObject({ id: plan.id, name: 'Unutra', publishedNumber: 1 });
    expect(view.plans[0]?.document.elements[0]?.tableId).toBe(tableId);
    expect(view.tables).toEqual([
      // orderingEnabled and version: for the board's table panel (A-212 B).
      {
        id: tableId,
        number: '7',
        name: null,
        capacity: null,
        orderingEnabled: true,
        version: expect.any(Number) as number,
      },
    ]);
    // Every role reads it.
    for (const email of [s.venue.manager.email, s.venue.kitchen.email, s.venue.owner.email]) {
      expect((await staffView(s, await signIn(t, email))).plans).toHaveLength(1);
    }

    expect((await audit(plan.id)).at(-1)).toMatchObject({
      action: 'floor_plan.published',
      actor_type: 'PLATFORM',
      actor_user_id: platformId,
      before: { state: 'UNLOCKED', published_number: null },
      after: { state: 'LOCKED', published_number: 1, elements: 1, tables: 1 },
    });
    // The boards hear of it, through the events staff already read.
    const events = await s.waiter.get(`${API}/venues/${s.venue.venueId}/events?after=0`);
    expect(events.body.events).toEqual([
      { type: 'floor_plan.changed', id: plan.id, version: 2, seq: expect.any(Number) as unknown },
    ]);
  });

  it('while unlocked, staff go on seeing the published version', async () => {
    const s = await scene();
    const tableId = await s.tableFor();
    const plan = await s.published(tableId);
    const unlocked = await s.act(plan.id, 'unlock', plan.version);
    expect(unlocked.status).toBe(200);
    expect(unlocked.body).toMatchObject({
      changed: true,
      plan: { state: 'UNLOCKED', publishedNumber: 1, hasDraft: true },
    });
    const moved = tableElement(tableId, 500);
    const saved = await s.save(plan.id, unlocked.body.plan.version as number, [moved]);
    expect(saved.status).toBe(200);

    expect((await staffView(s)).plans[0]?.document.elements[0]?.x).toBe(100);
    const detail = await platform.get(`${s.base}/${plan.id}`);
    expect(detail.body.published.elements[0].x).toBe(100);
    expect(detail.body.draft.elements[0].x).toBe(500);

    const published = await s.act(plan.id, 'publish', saved.body.version as number);
    expect(published.body.plan.publishedNumber).toBe(2);
    expect((await staffView(s)).plans[0]).toMatchObject({ publishedNumber: 2 });
    expect((await staffView(s)).plans[0]?.document.elements[0]?.x).toBe(500);
  });

  it('a locked plan changes nothing; unlocking twice is one change', async () => {
    const s = await scene();
    const plan = await s.published(await s.tableFor());
    const save = await s.save(plan.id, plan.version, []);
    expect(save.status).toBe(409);
    expect(save.body.error.details).toEqual({ reason: 'floor_plan_locked' });
    const publish = await s.act(plan.id, 'publish', plan.version);
    expect(publish.status).toBe(409);
    expect(publish.body.error.details).toEqual({ reason: 'floor_plan_locked' });
    // Already locked: nothing to discard, whatever version was sent.
    const discard = await s.act(plan.id, 'discard-draft', 999);
    expect(discard.status).toBe(200);
    expect(discard.body.changed).toBe(false);

    const first = await s.act(plan.id, 'unlock', plan.version);
    expect(first.body.changed).toBe(true);
    const again = await s.act(plan.id, 'unlock', plan.version);
    expect(again.status).toBe(200);
    expect(again.body.changed).toBe(false);
    expect((await audit(plan.id)).filter((e) => e.action === 'floor_plan.unlocked')).toHaveLength(
      1,
    );
  });

  it('discarding goes back to the last published version', async () => {
    const s = await scene();
    const tableId = await s.tableFor();
    const plan = await s.published(tableId);
    const unlocked = await s.act(plan.id, 'unlock', plan.version);
    const saved = await s.save(plan.id, unlocked.body.plan.version as number, []);
    const discarded = await s.act(plan.id, 'discard-draft', saved.body.version as number);
    expect(discarded.status).toBe(200);
    expect(discarded.body).toMatchObject({
      changed: true,
      plan: { state: 'LOCKED', publishedNumber: 1, hasDraft: false, draft: null },
    });
    expect(discarded.body.plan.published.elements).toHaveLength(1);
    expect((await audit(plan.id)).at(-1)?.action).toBe('floor_plan.draft_discarded');
    // The next draft starts from what is published, not from what was discarded.
    const next = await s.act(plan.id, 'unlock', discarded.body.plan.version as number);
    expect(next.body.plan.draft.elements).toHaveLength(1);
  });

  it('a plan never published has nothing to go back to', async () => {
    const s = await scene();
    const plan = await s.plan();
    const response = await s.act(plan.id, 'discard-draft', plan.version);
    expect(response.status).toBe(409);
    expect(response.body.error.details).toEqual({ reason: 'floor_plan_never_published' });
  });
});

describe('optimistic concurrency', () => {
  it('needs If-Match; a stale version is refused and changes nothing', async () => {
    const s = await scene();
    const plan = await s.plan();
    const without = await platform
      .put(`${s.base}/${plan.id}/draft`)
      .set(browser)
      .send(EMPTY_FLOOR_PLAN_DOCUMENT);
    expect(without.status).toBe(422);
    expect((await platform.post(`${s.base}/${plan.id}/publish`).set(browser)).status).toBe(422);

    const element = { ...tableElement(await s.tableFor()) };
    const first = await s.save(plan.id, plan.version, [element]);
    expect(first.status).toBe(200);
    // Another device still holds version 0.
    const stale = await s.save(plan.id, 0, []);
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { current_version: 1 },
    });
    const stalePublish = await s.act(plan.id, 'publish', 0);
    expect(stalePublish.body.error.code).toBe('VERSION_CONFLICT');
    expect((await platform.get(`${s.base}/${plan.id}`)).body.draft.elements).toHaveLength(1);
  });

  it('saving the same document again is no change: no version, no audit', async () => {
    const s = await scene();
    const plan = await s.plan();
    const elements = [tableElement(await s.tableFor())];
    const first = await s.save(plan.id, plan.version, elements);
    const entries = (await audit(plan.id)).length;
    const again = await s.save(plan.id, first.body.version as number, elements);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ changed: false, version: first.body.version });
    expect(await audit(plan.id)).toHaveLength(entries);
  });

  it('two saves at once: exactly one wins', async () => {
    const s = await scene();
    const plan = await s.plan();
    const tableId = await s.tableFor();
    const responses = await Promise.all(
      [100, 300].map((x) => s.save(plan.id, plan.version, [tableElement(tableId, x)])),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await platform.get(`${s.base}/${plan.id}`)).body.version).toBe(1);
  });

  it('saving the draft is not audited: the editor saves it by itself after every change', async () => {
    const s = await scene();
    const plan = await s.plan();
    const before = (await audit(plan.id)).map((entry) => entry.action);
    const stays = tableElement(await s.tableFor(), 100);
    const moves = tableElement(await s.tableFor(), 300);
    const first = await s.save(plan.id, plan.version, [stays, moves]);
    expect(first.status).toBe(200);
    const second = await s.save(plan.id, first.body.version as number, [
      stays,
      { ...moves, x: 400 },
    ]);
    expect(second.body).toMatchObject({ changed: true });
    expect((await audit(plan.id)).map((entry) => entry.action)).toEqual(before);
    // Publishing is audited, as unlocking and discarding are.
    await s.act(plan.id, 'publish', second.body.version as number);
    expect((await audit(plan.id)).map((entry) => entry.action)).toEqual([
      ...before,
      'floor_plan.published',
    ]);
  });
});

describe('real tables', () => {
  it('a table of another venue, an unknown one and a deleted one cannot be placed', async () => {
    const s = await scene();
    const other = await scene();
    const plan = await s.plan();
    const foreign = await other.tableFor();
    const deleted = await s.tableFor();
    expect(
      (await platform.delete(`${s.base}/tables/${deleted}`).set(browser).set('If-Match', '"0"'))
        .status,
    ).toBe(204);
    for (const tableId of [foreign, uuidv7(), deleted]) {
      const response = await s.save(plan.id, plan.version, [tableElement(tableId)]);
      expect(response.status).toBe(422);
      expect(response.body.error.details).toEqual({
        issues: [{ path: 'elements', message: 'unknown_table' }],
        table_ids: [tableId],
      });
    }
    expect((await platform.get(`${s.base}/${plan.id}`)).body.draft.elements).toEqual([]);
    expect(
      (
        await t.db.owner.query(`SELECT 1 FROM floor_plan_revision_tables WHERE table_id = $1`, [
          foreign,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it('a stored table is a real row: the placement follows the document', async () => {
    const s = await scene();
    const plan = await s.plan();
    const [one, two] = [await s.tableFor(), await s.tableFor()];
    const first = await s.save(plan.id, plan.version, [tableElement(one), tableElement(two)]);
    const placed = async () =>
      (
        await t.db.owner.query<{ table_id: string }>(
          `SELECT table_id FROM floor_plan_revision_tables p
             JOIN floor_plan_revisions r ON r.id = p.revision_id
            WHERE r.floor_plan_id = $1 AND r.kind = 'DRAFT' ORDER BY 1`,
          [plan.id],
        )
      ).rows.map((row) => row.table_id);
    expect(await placed()).toEqual([one, two].sort());
    await s.save(plan.id, first.body.version as number, [tableElement(two)]);
    expect(await placed()).toEqual([two]);
  });

  it('a table is on one space only; it moves by leaving the other one first', async () => {
    const s = await scene();
    const tableId = await s.tableFor();
    const terrace = await s.published(tableId, 'Terasa');
    const inside = await s.plan('Unutra');

    const taken = await s.save(inside.id, inside.version, [tableElement(tableId)]);
    expect(taken.status).toBe(409);
    expect(taken.body.error.details).toEqual({
      reason: 'table_on_another_floor_plan',
      table_ids: [tableId],
    });

    // Out of the terrace's draft: the inside's draft may now have it...
    const unlocked = await s.act(terrace.id, 'unlock', terrace.version);
    const left = await s.save(terrace.id, unlocked.body.plan.version as number, []);
    const moved = await s.save(inside.id, inside.version, [tableElement(tableId)]);
    expect(moved.status).toBe(200);
    // ...but it cannot be published while staff still see it on the terrace.
    const early = await s.act(inside.id, 'publish', moved.body.version as number);
    expect(early.status).toBe(409);
    expect(early.body.error.details.reason).toBe('table_on_another_floor_plan');

    await s.act(terrace.id, 'publish', left.body.version as number);
    const late = await s.act(inside.id, 'publish', moved.body.version as number);
    expect(late.status).toBe(200);
    const view = await staffView(s);
    expect(view.plans.find((p) => p.name === 'Terasa')?.document.elements).toEqual([]);
    expect(view.plans.find((p) => p.name === 'Unutra')?.document.elements).toHaveLength(1);
  });

  it('creating a table goes through the usual way: unique number, QR code, audit as PLATFORM', async () => {
    const s = await scene();
    const created = await platform.post(`${s.base}/tables`).set(browser).send({ number: '12' });
    expect(created.status).toBe(201);
    expect(created.body.qrCode.url).toMatch(/\/t\//);
    expect(created.body.table).toMatchObject({ number: '12', hasActiveQrCode: true });
    const tableId = created.body.table.id as string;

    const twice = await platform.post(`${s.base}/tables`).set(browser).send({ number: '12' });
    expect(twice.status).toBe(409);
    expect(twice.body.error.details).toEqual({ reason: 'table_number_taken' });

    const entries = await t.db.owner.query<{
      action: string;
      actor_type: string;
      actor_user_id: string;
    }>(
      `SELECT action, actor_type, actor_user_id FROM audit_logs
        WHERE venue_id = $1 AND action IN ('table.created', 'qr.created') ORDER BY action`,
      [s.venue.venueId],
    );
    expect(entries.rows).toEqual([
      { action: 'qr.created', actor_type: 'PLATFORM', actor_user_id: platformId },
      { action: 'table.created', actor_type: 'PLATFORM', actor_user_id: platformId },
    ]);

    // Its code works, and the image can be printed.
    const image = await platform.get(`${s.base}/tables/${tableId}/qr/image`);
    expect(image.status).toBe(200);
    expect(image.headers['content-type']).toBe('image/png');

    // It is an ordinary table for the venue.
    const list = await s.owner.get(`${API}/venues/${s.venue.venueId}/tables`);
    expect((list.body as { id: string }[]).map((table) => table.id)).toContain(tableId);
    expect(
      ((await platform.get(`${s.base}/tables`)).body as { id: string }[]).map((table) => table.id),
    ).toContain(tableId);
  });

  it('a table made from the plan waits for its publication: no guest until then (A-186)', async () => {
    const s = await scene();
    const created = await platform.post(`${s.base}/tables`).set(browser).send({ number: '21' });
    expect(created.status).toBe(201);
    expect(created.body.table).toMatchObject({ active: false, awaitingFloorPlan: true });
    const tableId = created.body.table.id as string;
    const token = tokenOfQrUrl(created.body.qrCode.url as string);
    const refused = await scan(t, token);
    expect(refused.status).toBe(404);
    expect(refused.body.error.code).toBe('QR_INVALID');

    // Saving the draft changes nothing; publishing the plan opens the table.
    const plan = await s.plan();
    const saved = await s.save(plan.id, plan.version, [tableElement(tableId)]);
    const row = async () =>
      (
        await t.db.owner.query<{ active: boolean; awaiting_floor_plan: boolean; version: number }>(
          'SELECT active, awaiting_floor_plan, version FROM tables WHERE id = $1',
          [tableId],
        )
      ).rows[0];
    expect(await row()).toEqual({ active: false, awaiting_floor_plan: true, version: 0 });
    const published = await s.act(plan.id, 'publish', saved.body.version as number);
    expect(published.status).toBe(200);
    expect(await row()).toEqual({ active: true, awaiting_floor_plan: false, version: 1 });
    expect((await scan(t, token)).status).toBe(201);
    const entry = await t.db.owner.query<{ actor_type: string; after: unknown }>(
      `SELECT actor_type, after FROM audit_logs WHERE entity_id = $1 AND action = 'table.updated'`,
      [tableId],
    );
    expect(entry.rows).toEqual([
      { actor_type: 'PLATFORM', after: expect.objectContaining({ active: true }) as unknown },
    ]);
  });

  it('a waiting table the owner switches on waits no more: switched off again, a publication leaves it off', async () => {
    const s = await scene();
    const tableId = await s.tableFor();
    const url = `${API}/venues/${s.venue.venueId}/tables/${tableId}`;
    const on = await s.owner.patch(url).set(browser).set('If-Match', '"0"').send({ active: true });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ active: true, awaitingFloorPlan: false });
    const off = await s.owner
      .patch(url)
      .set(browser)
      .set('If-Match', '"1"')
      .send({ active: false });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ active: false, awaitingFloorPlan: false });

    await s.published(tableId);
    const after = await t.db.owner.query<{ active: boolean; awaiting_floor_plan: boolean }>(
      'SELECT active, awaiting_floor_plan FROM tables WHERE id = $1',
      [tableId],
    );
    expect(after.rows).toEqual([{ active: false, awaiting_floor_plan: false }]);
  });

  it('the database keeps a waiting table inactive', async () => {
    const s = await scene();
    const tableId = await s.tableFor();
    await expect(
      t.db.owner.query('UPDATE tables SET active = true WHERE id = $1', [tableId]),
    ).rejects.toThrow(/tables_awaiting_floor_plan_check/);
  });

  it('a table is changed with the usual rules, as PLATFORM', async () => {
    const s = await scene();
    const tableId = await s.tableFor();
    const changed = await platform
      .patch(`${s.base}/tables/${tableId}`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ capacity: 4 });
    expect(changed.status).toBe(200);
    expect(changed.body.capacity).toBe(4);
    const stale = await platform
      .patch(`${s.base}/tables/${tableId}`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ capacity: 6 });
    expect(stale.status).toBe(409);
    const entry = await t.db.owner.query<{ actor_type: string }>(
      `SELECT actor_type FROM audit_logs WHERE entity_id = $1 AND action = 'table.updated'`,
      [tableId],
    );
    expect(entry.rows).toEqual([{ actor_type: 'PLATFORM' }]);
  });

  it('a table with an order in play cannot be deleted, not by a platform administrator either', async () => {
    const s = await scene();
    const guest = await seatGuest(t, s.owner, s.venue.venueId);
    const placed = await placeOrder(guest.agent, {
      items: [{ productId: s.venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    expect(placed.status).toBe(201);
    const refused = await platform
      .delete(`${s.base}/tables/${guest.table.id}`)
      .set(browser)
      .set('If-Match', '"0"');
    expect(refused.status).toBe(409);
    expect(refused.body.error.details).toEqual({ reason: 'table_has_open_orders' });
  });

  it('a table deleted after the publication: it leaves the plan at once (A-212 B); the next draft has no place for it', async () => {
    const s = await scene();
    const stays = await s.tableFor();
    const goes = await s.tableFor();
    const plan = await s.plan();
    const saved = await s.save(plan.id, plan.version, [tableElement(stays), tableElement(goes)]);
    const published = await s.act(plan.id, 'publish', saved.body.version as number);
    // By the owner, through the venue's own route (version 1: the publication switched it on).
    const removed = await s.owner
      .delete(`${API}/venues/${s.venue.venueId}/tables/${goes}`)
      .set(browser)
      .set('If-Match', '"1"');
    expect(removed.status).toBe(204);

    const view = await staffView(s);
    expect(view.tables.map((table) => table.id)).toEqual([stays]);
    // A-212 B: a new published version without it, written by the system.
    expect(view.plans[0]?.document.elements).toHaveLength(1);
    expect(view.plans[0]?.publishedNumber).toBe(2);
    expect((await audit(plan.id)).at(-1)).toMatchObject({
      action: 'floor_plan.table_removed',
      actor_type: 'SYSTEM',
      actor_user_id: null,
      after: { table_id: goes, published_number: 2, in_draft: false, caused_by: s.venue.owner.id },
    });

    const current = await platform.get(`${s.base}/${plan.id}`);
    expect(current.body.version).toBe((published.body.plan.version as number) + 1);
    const unlocked = await s.act(plan.id, 'unlock', current.body.version as number);
    expect(unlocked.body.plan.draft.elements).toHaveLength(1);
    expect((await audit(plan.id)).at(-1)?.after).toMatchObject({ removed_deleted_tables: 0 });
  });
});

describe('the spaces', () => {
  it('a name is unique per venue; renaming a published plan tells the boards', async () => {
    const s = await scene();
    const plan = await s.published(await s.tableFor(), 'Unutra');
    const other = await s.plan('Terasa');
    const taken = await platform
      .patch(`${s.base}/${other.id}`)
      .set(browser)
      .set('If-Match', `"${String(other.version)}"`)
      .send({ name: 'Unutra' });
    expect(taken.status).toBe(409);
    expect(taken.body.error.details).toEqual({ reason: 'floor_plan_name_taken' });
    expect((await platform.post(s.base).set(browser).send({ name: 'Unutra' })).status).toBe(409);

    const renamed = await platform
      .patch(`${s.base}/${plan.id}`)
      .set(browser)
      .set('If-Match', `"${String(plan.version)}"`)
      .send({ name: 'Prizemlje' });
    expect(renamed.status).toBe(200);
    expect((await staffView(s)).plans[0]?.name).toBe('Prizemlje');
    const events = await s.waiter.get(`${API}/venues/${s.venue.venueId}/events?after=0`);
    expect((events.body.events as { type: string }[]).map((event) => event.type)).toEqual([
      'floor_plan.changed',
      'floor_plan.changed',
    ]);
  });

  it('deleting a plan leaves its tables; staff stop seeing it; the name is free again', async () => {
    const s = await scene();
    const tableId = await s.tableFor();
    const plan = await s.published(tableId, 'Kat');
    const removed = await platform
      .delete(`${s.base}/${plan.id}`)
      .set(browser)
      .set('If-Match', `"${String(plan.version)}"`);
    expect(removed.status).toBe(204);
    expect(await staffView(s)).toEqual({ plans: [], tables: [] });
    expect((await platform.get(`${s.base}/${plan.id}`)).status).toBe(404);
    expect((await s.owner.get(`${API}/venues/${s.venue.venueId}/tables/${tableId}`)).status).toBe(
      200,
    );
    await s.plan('Kat');
    // The table is free for another plan.
    const other = await s.plan();
    expect((await s.save(other.id, other.version, [tableElement(tableId)])).status).toBe(200);
    expect((await audit(plan.id)).at(-1)?.action).toBe('floor_plan.deleted');
  });

  it('has a limit per venue', async () => {
    const s = await scene();
    await t.db.owner.query(
      `INSERT INTO floor_plans (id, venue_id, name)
       SELECT gen_random_uuid(), $1, 'P' || n FROM generate_series(1, $2::int) AS n`,
      [s.venue.venueId, FLOOR_PLAN_LIMITS.plansPerVenue],
    );
    const response = await platform.post(s.base).set(browser).send({ name: 'Previše' });
    expect(response.status).toBe(409);
    expect(response.body.error.details.reason).toBe('too_many_floor_plans');
  });
});

describe('validation on the server', () => {
  it.each([
    ['markup in a label', { type: 'label', text: '<img src=x>' }],
    ['an unknown element', { type: 'sofa' }],
    ['an element outside the plan', { type: 'plant', x: 1990 }],
  ])('refuses %s, and stores nothing', async (_name, overrides) => {
    const s = await scene();
    const plan = await s.plan();
    const element = {
      id: uuidv7(),
      x: 0,
      y: 0,
      w: 50,
      h: 50,
      rotation: 0,
      ...overrides,
    };
    const response = await s.save(plan.id, plan.version, [element]);
    expect(response.status).toBe(422);
    expect((await platform.get(`${s.base}/${plan.id}`)).body.version).toBe(0);
  });

  it('a label is stored and given back as plain text', async () => {
    const s = await scene();
    const plan = await s.plan();
    const label = {
      id: uuidv7(),
      type: 'label',
      text: 'Šank & kuhinja',
      x: 0,
      y: 0,
      w: 100,
      h: 40,
      rotation: 0,
    };
    expect((await s.save(plan.id, plan.version, [label])).status).toBe(200);
    expect((await platform.get(`${s.base}/${plan.id}`)).body.draft.elements[0].text).toBe(
      'Šank & kuhinja',
    );
  });
});

describe('who may do what', () => {
  it('staff of the venue, whatever the role, change nothing: 403 on every write', async () => {
    const s = await scene();
    const tableId = await s.tableFor();
    const plan = await s.published(tableId);
    for (const email of [
      s.venue.owner.email,
      s.venue.manager.email,
      s.venue.waiter.email,
      s.venue.kitchen.email,
    ]) {
      const agent = await signIn(t, email);
      const writes = [
        agent.post(s.base).set(browser).send({ name: 'Moj' }),
        agent.post(`${s.base}/${plan.id}/unlock`).set(browser).set('If-Match', '"0"'),
        agent.put(`${s.base}/${plan.id}/draft`).set(browser).send(EMPTY_FLOOR_PLAN_DOCUMENT),
        agent.post(`${s.base}/${plan.id}/publish`).set(browser).set('If-Match', '"0"'),
        agent.post(`${s.base}/${plan.id}/discard-draft`).set(browser).set('If-Match', '"0"'),
        agent.delete(`${s.base}/${plan.id}`).set(browser).set('If-Match', '"0"'),
        agent.post(`${s.base}/tables`).set(browser).send({ number: '99' }),
      ];
      for (const write of writes) expect((await write).status, email).toBe(403);
      // Nor can they read the drafts.
      expect((await agent.get(`${s.base}/${plan.id}`)).status, email).toBe(403);
    }
    expect((await staffView(s)).plans[0]?.publishedNumber).toBe(1);
  });

  it('staff of another venue get 404, and see no draft or plan of this one', async () => {
    const s = await scene();
    await s.published(await s.tableFor());
    const other = await scene();
    expect((await other.owner.get(`${API}/venues/${s.venue.venueId}/floor-plans`)).status).toBe(
      404,
    );
    expect((await staffView(other)).plans).toEqual([]);
  });

  it('a plan of another venue does not exist on this one, not for the administrator either', async () => {
    const s = await scene();
    const other = await scene();
    const theirs = await other.plan();
    expect((await platform.get(`${s.base}/${theirs.id}`)).status).toBe(404);
    expect((await s.save(theirs.id, theirs.version, [])).status).toBe(404);
    const theirTable = await other.tableFor();
    expect(
      (
        await platform
          .patch(`${s.base}/tables/${theirTable}`)
          .set(browser)
          .set('If-Match', '"0"')
          .send({ capacity: 2 })
      ).status,
    ).toBe(404);
  });

  it('an unknown or malformed venue is 404; one that is not active is 403', async () => {
    for (const venueId of [uuidv7(), 'not-a-uuid']) {
      const base = `${API}/platform/venues/${venueId}/floor-plans`;
      expect((await platform.get(base)).status, venueId).toBe(404);
      expect((await platform.post(base).set(browser).send({ name: 'X' })).status, venueId).toBe(
        404,
      );
    }
    const s = await scene();
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [
      s.venue.venueId,
    ]);
    const response = await platform.post(s.base).set(browser).send({ name: 'X' });
    expect(response.status).toBe(403);
    expect(response.body.error.details).toEqual({ reason: 'venue_inactive' });
  });

  it('the administrator reads nothing of the orders, guests, events, analytics or audit of the venue (A-188)', async () => {
    const s = await scene();
    const guest = await seatGuest(t, s.owner, s.venue.venueId);
    const placed = await placeOrder(guest.agent, {
      items: [{ productId: s.venue.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    const venue = `${API}/venues/${s.venue.venueId}`;
    // Its data, staff, tables and menu are for setting it up (A-188): platform-setup.test.ts.
    for (const path of [
      `${venue}/orders`,
      `${venue}/orders/${placed.body.id as string}`,
      `${venue}/events`,
      `${venue}/audit`,
      `${venue}/analytics?from=2026-01-01&to=2026-01-02`,
    ]) {
      expect((await platform.get(path)).status, path).toBe(404);
    }
    // And no answer of the floor plan routes carries any of it.
    const plan = await s.plan();
    const answers = JSON.stringify([
      (await platform.get(s.base)).body,
      (await platform.get(`${s.base}/${plan.id}`)).body,
      (await platform.get(`${s.base}/tables`)).body,
    ]);
    expect(answers).not.toContain(placed.body.id as string);
    expect(answers).not.toContain(s.venue.owner.email);
  });

  it('a former administrator is refused at once', async () => {
    const s = await scene();
    const former = await createUser(t, `former-${uuidv7()}@example.test`, 'Former', {
      platformAdmin: true,
    });
    const agent = await signIn(t, former.email);
    expect((await agent.get(s.base)).status).toBe(200);
    await t.db.owner.query(`UPDATE users SET is_platform_admin = false WHERE id = $1`, [former.id]);
    expect((await agent.get(s.base)).status).toBe(403);
    expect((await agent.post(s.base).set(browser).send({ name: 'X' })).status).toBe(403);
  });

  it('this module touches floor plans and tables only: no order, guest, member, menu or report', () => {
    const directory = new URL('../src/modules/floor-plans/', import.meta.url);
    const sources = readdirSync(fileURLToPath(directory)).map((file) =>
      readFileSync(new URL(file, directory), 'utf8'),
    );
    expect(sources.length).toBeGreaterThanOrEqual(2);
    for (const source of sources) {
      expect(source).not.toMatch(
        /tx\.(order|guestSession|venueMember|product|category|analytics|auditLog|user)\w*\./,
      );
      expect(source).not.toMatch(
        /modules\/(orders|guest|members|menu|reports)|\.\.\/(orders|guest|members|menu|reports)\//,
      );
      expect(source).not.toMatch(/FROM\s+(orders|guest_sessions|venue_members|products)/i);
    }
  });
});

describe('a venue without a floor plan', () => {
  it('works as before: an empty answer, and the tables are untouched', async () => {
    const s = await scene();
    const table = await createTable(s.owner, s.venue.venueId);
    expect(await staffView(s)).toEqual({ plans: [], tables: [] });
    expect((await s.owner.get(`${API}/venues/${s.venue.venueId}/tables/${table.id}`)).status).toBe(
      200,
    );
  });
});

describe('a table made in "Stolovi i QR" is on the floor plan at once (A-212 B)', () => {
  interface PlanElement {
    id: string;
    type: string;
    tableId?: string;
    x: number;
    y: number;
    w: number;
    h: number;
    shape?: string;
  }

  /** A table of the venue made by the owner (no published plan yet: not placed). */
  const ownTable = async (s: Scene, body: Record<string, unknown>) => {
    const response = await s.owner
      .post(`${API}/venues/${s.venue.venueId}/tables`)
      .set(browser)
      .send(body);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return {
      id: response.body.table.id as string,
      token: tokenOfQrUrl(response.body.qrCode.url as string),
    };
  };
  const planElements = async (s: Scene, planId: string): Promise<PlanElement[]> => {
    const view = await staffView(s);
    return (view.plans.find((plan) => plan.id === planId)?.document.elements ??
      []) as PlanElement[];
  };
  const events = async (s: Scene, planId: string) =>
    (
      await t.db.owner.query<{ type: string }>(
        `SELECT type FROM outbox_events WHERE venue_id = $1 AND aggregate_id = $2 ORDER BY seq`,
        [s.venue.venueId, planId],
      )
    ).rows.map((row) => row.type);
  const batch = (s: Scene, body: Record<string, unknown>) =>
    s.owner
      .post(`${API}/venues/${s.venue.venueId}/tables/batch`)
      .set(browser)
      .set('Idempotency-Key', uuidv7())
      .send(body);

  /** A published plan "Unutra" with one table of the area "Unutra", made by the owner. */
  async function withPlan(s: Scene) {
    const first = await ownTable(s, { number: 'U1', area: 'Unutra', capacity: 4 });
    const plan = await s.plan('Unutra');
    const saved = await s.save(plan.id, plan.version, [tableElement(first.id, 100)]);
    const published = await s.act(plan.id, 'publish', saved.body.version as number);
    expect(published.status).toBe(200);
    return { plan: { id: plan.id, version: published.body.plan.version as number }, first };
  }

  it('a new table stands beside the last of its area, as a new published version, by the system; its code works', async () => {
    const s = await scene();
    const { plan, first } = await withPlan(s);
    const before = await events(s, plan.id);
    const second = await ownTable(s, { number: 'U2', area: 'Unutra' });

    const elements = await planElements(s, plan.id);
    const model = elements.find((element) => element.tableId === first.id);
    const placed = elements.find((element) => element.tableId === second.id);
    expect(placed).toMatchObject({ type: 'table', shape: 'round', w: 80, h: 80, y: model?.y });
    expect(placed?.x).toBe((model?.x ?? 0) + 80 + 40);
    expect((await staffView(s)).plans[0]?.publishedNumber).toBe(2);
    expect((await staffView(s)).tables.map((table) => table.id)).toContain(second.id);
    expect((await audit(plan.id)).at(-1)).toMatchObject({
      action: 'floor_plan.table_placed',
      actor_type: 'SYSTEM',
      actor_user_id: null,
      after: {
        table_id: second.id,
        element_id: placed?.id,
        published_number: 2,
        in_draft: false,
        in_new_tables_zone: false,
        caused_by: s.venue.owner.id,
      },
    });
    expect((await events(s, plan.id)).slice(before.length)).toEqual(['floor_plan.changed']);
    // Its QR code works at once (only a table made ON the editor waits, A-186).
    expect((await scan(t, second.token)).status).toBe(201);
  });

  it('"Dodaj još jedan" stands beside the table it copied; "Dodaj više" places each, one event per plan', async () => {
    const s = await scene();
    const { plan, first } = await withPlan(s);
    const next = await batch(s, { kind: 'next' });
    expect(next.status).toBe(201);
    const copy = next.body.tables[0] as { id: string };
    let elements = await planElements(s, plan.id);
    const model = elements.find((element) => element.tableId === first.id);
    expect(elements.find((element) => element.tableId === copy.id)).toMatchObject({
      y: model?.y,
      x: (model?.x ?? 0) + 120,
    });

    const before = await events(s, plan.id);
    const range = await batch(s, { kind: 'range', from: 'R10', to: 'R12', area: 'Unutra' });
    expect(range.status).toBe(201);
    elements = await planElements(s, plan.id);
    const ids = (range.body.tables as { id: string }[]).map((table) => table.id);
    const placed = ids.map((id) => elements.find((element) => element.tableId === id));
    expect(placed.every((element) => element !== undefined)).toBe(true);
    expect(
      new Set(placed.map((element) => `${String(element?.x)},${String(element?.y)}`)).size,
    ).toBe(3);
    expect((await events(s, plan.id)).slice(before.length)).toEqual(['floor_plan.changed']);
    // One new published version for the whole request.
    expect((await staffView(s)).plans[0]?.publishedNumber).toBe(3);
  });

  it('the plan of its area, else a plan named like it, else the first', async () => {
    const s = await scene();
    const inside = await ownTable(s, { number: 'U1', area: 'Unutra' });
    const outside = await ownTable(s, { number: 'U2', area: 'Terasa' });
    const unutra = await s.plan('Unutra');
    const terasa = await s.plan('Terasa');
    const vrt = await s.plan('Vrt');
    for (const [plan, tableId] of [
      [unutra, inside.id],
      [terasa, outside.id],
      [vrt, null],
    ] as const) {
      const saved = await s.save(
        plan.id,
        plan.version,
        tableId === null ? [] : [tableElement(tableId)],
      );
      expect((await s.act(plan.id, 'publish', saved.body.version as number)).status).toBe(200);
    }
    const onTerrace = await ownTable(s, { number: 'U3', area: 'terasa ' });
    const inGarden = await ownTable(s, { number: 'U4', area: 'Vrt' });
    const nowhere = await ownTable(s, { number: 'U5' });
    const holder = async (tableId: string) =>
      (await staffView(s)).plans.find((plan) =>
        plan.document.elements.some((element) => element.tableId === tableId),
      )?.name;
    expect(await holder(onTerrace.id)).toBe('Terasa');
    expect(await holder(inGarden.id)).toBe('Vrt');
    // No area: the first plan (by order, then age).
    expect(await holder(nowhere.id)).toBe((await staffView(s)).plans[0]?.name);
  });

  it('while the plan is being edited, the table goes into the draft too; the editor is told to reload, never drops it', async () => {
    const s = await scene();
    const { plan } = await withPlan(s);
    const unlocked = await s.act(plan.id, 'unlock', plan.version);
    expect(unlocked.status).toBe(200);
    const editorVersion = unlocked.body.plan.version as number;

    const added = await ownTable(s, { number: 'U2', area: 'Unutra' });
    const detail = await platform.get(`${s.base}/${plan.id}`);
    expect(detail.body.version).toBe(editorVersion + 1);
    const inDraft = (detail.body.draft.elements as PlanElement[]).find(
      (element) => element.tableId === added.id,
    );
    expect(inDraft).toBeDefined();
    expect((await audit(plan.id)).at(-1)?.after).toMatchObject({ in_draft: true });
    // Staff see it at once, the plan stays open for the editor.
    expect((await planElements(s, plan.id)).some((element) => element.tableId === added.id)).toBe(
      true,
    );

    // The editor's next save, made on the old version, is refused: it reloads.
    const stale = await s.save(
      plan.id,
      editorVersion,
      unlocked.body.plan.draft.elements as unknown[],
    );
    expect(stale.status).toBe(409);
    // Publishing what it then sees keeps the table.
    const published = await s.act(plan.id, 'publish', detail.body.version as number);
    expect(published.status).toBe(200);
    expect((await planElements(s, plan.id)).some((element) => element.tableId === added.id)).toBe(
      true,
    );
  });

  it('deleted in "Stolovi i QR" while the plan is being edited: out of the draft and the published plan', async () => {
    const s = await scene();
    const { plan, first } = await withPlan(s);
    const unlocked = await s.act(plan.id, 'unlock', plan.version);
    expect(unlocked.status).toBe(200);
    const removed = await s.owner
      .delete(`${API}/venues/${s.venue.venueId}/tables/${first.id}`)
      .set(browser)
      .set('If-Match', '"0"');
    expect(removed.status).toBe(204);
    const detail = await platform.get(`${s.base}/${plan.id}`);
    expect(detail.body.draft.elements).toEqual([]);
    expect(detail.body.published.elements).toEqual([]);
    // The draft can be published (no unknown table left in it).
    expect((await s.act(plan.id, 'publish', detail.body.version as number)).status).toBe(200);
  });

  it('a venue without a published plan: nothing is placed; a table made on the editor waits there (A-186)', async () => {
    const s = await scene();
    const draftOnly = await s.plan('Unutra');
    const table = await ownTable(s, { number: 'U1', area: 'Unutra' });
    const detail = await platform.get(`${s.base}/${draftOnly.id}`);
    expect(detail.body.draft.elements).toEqual([]);
    expect(detail.body.version).toBe(draftOnly.version);
    expect((await scan(t, table.token)).status).toBe(201);

    // A table made on the editor is not placed by the system: the editor places it.
    const s2 = await scene();
    const { plan: plan2 } = await withPlan(s2);
    const waiting = await s2.tableFor();
    expect((await planElements(s2, plan2.id)).some((element) => element.tableId === waiting)).toBe(
      false,
    );
  });
});
