import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REALTIME } from '@tableflow/types';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  appInHooks,
  browser,
  createTestApp,
  createUser,
  createVenue,
  placeOrder,
  seatGuest,
  signIn,
  totpCode,
} from './support/harness.ts';
import { closeAllSockets, connect, staffLogin } from './support/realtime.ts';

/**
 * A-188: a platform administrator sets a venue up (its data, staff, tables and
 * QR codes, menu and prices) through the venue's own routes, as a
 * PlatformVenueActor that is never a member, and still sees nothing of its
 * orders, guests, events, analytics or audit log.
 */

let t: TestApp;
let admin: supertest.Agent;
let adminId: string;
let counter = 0;

beforeAll(async () => {
  t = await createTestApp({ database: 'platform_setup' });
  const user = await createUser(t, 'platform@example.test', 'Platform', { platformAdmin: true });
  adminId = user.id;
  admin = await signIn(t, user.email);
});

afterAll(async () => {
  closeAllSockets();
  await t.close();
});

async function venue(): Promise<VenueWithUsers & { url: string }> {
  counter += 1;
  const created = await createVenue(t, `Setup${String(counter)}`);
  return { ...created, url: `${API}/venues/${created.venueId}` };
}

const auditOf = async (venueId: string, action: string) =>
  (
    await t.db.owner.query<{ actor_type: string; actor_user_id: string }>(
      `SELECT actor_type, actor_user_id FROM audit_logs WHERE venue_id = $1 AND action = $2
        ORDER BY created_at, id`,
      [venueId, action],
    )
  ).rows;

describe('the platform sets a venue up through its own routes', () => {
  it('menu and prices, tables, settings with legal data, staff: each audited as PLATFORM', async () => {
    const v = await venue();
    const category = await admin
      .post(`${v.url}/categories`)
      .set(browser)
      .send({ name: { hr: 'Topli napitci' } });
    expect(category.status, JSON.stringify(category.body)).toBe(201);
    const product = await admin
      .post(`${v.url}/products`)
      .set(browser)
      .send({
        categoryId: category.body.id as string,
        name: { hr: 'Kava s mlijekom' },
        priceGross: 220,
      });
    expect(product.status, JSON.stringify(product.body)).toBe(201);
    const repriced = await admin
      .patch(`${v.url}/products/${product.body.id as string}`)
      .set(browser)
      .set('If-Match', `"${String(product.body.version as number)}"`)
      .send({ priceGross: 250 });
    expect(repriced.status, JSON.stringify(repriced.body)).toBe(200);
    expect(repriced.body.priceGross).toBe(250);

    const table = await admin.post(`${v.url}/tables`).set(browser).send({ number: 'P1' });
    expect(table.status).toBe(201);

    const settings = await admin.get(v.url);
    expect(settings.status).toBe(200);
    const legal = await admin
      .patch(v.url)
      .set(browser)
      .set('If-Match', `"${String(settings.body.version as number)}"`)
      .send({ legalName: 'Kafić d.o.o.' });
    expect(legal.status, JSON.stringify(legal.body)).toBe(200);

    const members = await admin.get(`${v.url}/members`);
    expect(members.status).toBe(200);
    expect((members.body as unknown[]).length).toBe(3);
    const invited = await admin
      .post(`${v.url}/invitations`)
      .set(browser)
      .send({ email: 'second-owner@example.test', roles: ['OWNER'] });
    expect(invited.status, JSON.stringify(invited.body)).toBe(201);

    for (const action of [
      'category.created',
      'product.created',
      'product.price_changed',
      'table.created',
      'venue.legal_updated',
      'invitation.created',
    ]) {
      expect(await auditOf(v.venueId, action), action).toEqual([
        { actor_type: 'PLATFORM', actor_user_id: adminId },
      ]);
    }
  });

  it('is never a member: no membership row, whatever it did', async () => {
    const v = await venue();
    await admin.post(`${v.url}/tables`).set(browser).send({ number: 'P2' });
    const rows = await t.db.owner.query(`SELECT 1 FROM venue_members WHERE user_id = $1`, [
      adminId,
    ]);
    expect(rows.rowCount).toBe(0);
  });

  it('keeps the members rules: the last owner cannot be removed or demoted', async () => {
    const v = await venue();
    const members = (await admin.get(`${v.url}/members`)).body as { id: string; roles: string[] }[];
    const owner = members.find((member) => member.roles.includes('OWNER'));
    const demoted = await admin
      .patch(`${v.url}/members/${owner?.id ?? ''}`)
      .set(browser)
      .send({ roles: ['WAITER'] });
    expect(demoted.status).toBe(409);
    expect(demoted.body.error.code).toBe('LAST_OWNER');
    const removed = await admin.delete(`${v.url}/members/${owner?.id ?? ''}`).set(browser);
    expect(removed.body.error.code).toBe('LAST_OWNER');
  });

  it("owners and waiters no longer set anything up: tables are the platform's (A-213)", async () => {
    const v = await venue();
    for (const email of [v.owner.email, v.waiter.email]) {
      const agent = await signIn(t, email);
      const table = await agent
        .post(`${v.url}/tables`)
        .set(browser)
        .send({ number: `M${email.slice(0, 3)}` });
      expect(table.status, email).toBe(403);
    }
    expect(await auditOf(v.venueId, 'table.created')).toEqual([]);
  });
});

describe('what the platform never sees', () => {
  it('orders, one order, transitions, events, analytics, the audit log: 404 like an outsider', async () => {
    const v = await venue();
    const owner = await signIn(t, v.owner.email);
    const guest = await seatGuest(t, v.venueId);
    const placed = await placeOrder(guest.agent, {
      items: [{ productId: v.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    expect(placed.status).toBe(201);
    const orderId = placed.body.id as string;
    // The owner sees it; the platform, below, does not.
    expect((await owner.get(`${v.url}/orders/${orderId}`)).status).toBe(200);
    for (const [method, path] of [
      ['get', `${v.url}/orders`],
      ['get', `${v.url}/orders/${orderId}`],
      ['post', `${v.url}/orders/${orderId}/transitions`],
      ['post', `${v.url}/orders/${orderId}/acknowledge`],
      ['get', `${v.url}/events`],
      ['get', `${v.url}/analytics?from=2026-01-01&to=2026-01-02`],
      ['get', `${v.url}/audit`],
    ] as const) {
      const response = await admin[method](path).set(browser).send({ to: 'CONFIRMED' });
      expect(response.status, path).toBe(404);
      expect(response.body.error.code, path).toBe('NOT_FOUND');
    }
    // Nothing it can read carries an order or a guest.
    const answers = JSON.stringify(
      await Promise.all(
        [
          v.url,
          `${v.url}/members`,
          `${v.url}/invitations`,
          `${v.url}/tables`,
          `${v.url}/tables/${guest.table.id}`,
          `${v.url}/menu`,
          `${v.url}/products`,
          `${v.url}/floor-plans`,
        ].map(async (path) => (await admin.get(path)).body as unknown),
      ),
    );
    expect(answers).not.toContain(orderId);
    const sessions = await t.db.owner.query<{ id: string }>(
      'SELECT id FROM guest_sessions WHERE venue_id = $1',
      [v.venueId],
    );
    for (const session of sessions.rows) expect(answers).not.toContain(session.id);
  });

  it('the staff realtime room is for members only', async () => {
    const v = await venue();
    const login = await staffLogin(t, 'platform@example.test');
    const result = await connect(t, REALTIME.staffNamespace, {
      cookie: login.cookie,
      venueId: v.venueId,
    });
    expect(result).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('a venue that is not active is refused; an unknown one is 404', async () => {
    const v = await venue();
    await t.db.owner.query(`UPDATE venues SET status = 'SUSPENDED' WHERE id = $1`, [v.venueId]);
    const refused = await admin.get(`${v.url}/menu`);
    expect(refused.status).toBe(403);
    expect(refused.body.error.details).toEqual({ reason: 'venue_inactive' });
    expect(
      (await admin.get(`${API}/venues/0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07/menu`)).status,
    ).toBe(404);
  });

  it('a former platform administrator is refused at once', async () => {
    const v = await venue();
    const user = await createUser(t, 'former-platform@example.test', 'Former', {
      platformAdmin: true,
    });
    const former = await signIn(t, user.email);
    expect((await former.get(`${v.url}/menu`)).status).toBe(200);
    await t.db.owner.query('UPDATE users SET is_platform_admin = false WHERE id = $1', [user.id]);
    const after = await former.post(`${v.url}/tables`).set(browser).send({ number: 'X1' });
    expect([403, 404]).toContain(after.status);
  });

  it('the code that lets the platform in reads no order, guest, analytics or audit data', () => {
    const files = [
      '../src/common/guards/policy.guard.ts',
      '../src/common/security/staff-access.ts',
      '../src/common/security/policies.ts',
    ].map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));
    for (const source of files) {
      expect(source).not.toMatch(/tx\.(order|guestSession|analytics|auditLog)\w*\./);
      expect(source).not.toMatch(/modules\/(orders|guest|reports|events)/);
    }
  });

  it('the modules it reaches read orders only to refuse deleting a table that has some', () => {
    const reached = ['venues', 'members', 'menu', 'media', 'tables'];
    const uses: string[] = [];
    for (const module of reached) {
      const directory = new URL(`../src/modules/${module}/`, import.meta.url);
      for (const file of readdirSync(fileURLToPath(directory))) {
        const source = readFileSync(new URL(file, directory), 'utf8');
        for (const match of source.matchAll(
          /tx\.(order|guestSession|analytics\w*|auditLog)\w*\.\w+|modules\/(orders|guest|reports|events)\/[\w-]+|\.\.\/(orders|guest|reports|events)\/[\w-]+/g,
        )) {
          uses.push(`${module}/${file}: ${match[0]}`);
        }
      }
    }
    expect(uses).toEqual([
      // The overview: the platform's last change, PLATFORM entries only (test below).
      'venues/venues.service.ts: tx.auditLog.findFirst',
      'tables/tables.service.ts: ../orders/order-visibility',
      'tables/tables.service.ts: tx.order.count',
    ]);
  });
});

describe('the console (E2)', () => {
  it('lists venues with a search by name, their live tables and whether a plan is published', async () => {
    const v = await venue();
    const table = await admin.post(`${v.url}/tables`).set(browser).send({ number: 'L1' });
    expect(table.status).toBe(201);
    const name = (await admin.get(v.url)).body.name as string;
    const found = await admin.get(`${API}/platform/venues`).query({ q: name.toLowerCase() });
    expect(found.status).toBe(200);
    const row = (
      found.body as { id: string; tableCount: number; hasPublishedPlan: boolean }[]
    ).find((candidate) => candidate.id === v.venueId);
    expect(row).toMatchObject({
      tableCount: expect.any(Number) as unknown,
      hasPublishedPlan: false,
    });
    const none = await admin.get(`${API}/platform/venues`).query({ q: 'nema-takvog-kafica' });
    expect(none.body).toEqual([]);
    // A-213, 5: a part of the name, whatever its case and its diacritics.
    await t.db.owner.query(
      `UPDATE venues SET name = 'Caffè Šimunović Đurđa', legal_name = 'Žuta Kuća d.o.o.' WHERE id = $1`,
      [v.venueId],
    );
    for (const q of ['simunovic', 'ŠIMUN', 'caffe', 'đurđ', 'DURD', 'zuta kuca', 'Ć']) {
      const hit = await admin.get(`${API}/platform/venues`).query({ q });
      expect(
        (hit.body as { id: string }[]).map((venue) => venue.id),
        q,
      ).toContain(v.venueId);
    }
    // Staff of a venue cannot list venues.
    const owner = await signIn(t, v.owner.email);
    expect((await owner.get(`${API}/platform/venues`)).status).toBe(403);
  });

  it("the overview counts what the venue has and names the platform's last change, PLATFORM entries only", async () => {
    const v = await venue();
    const empty = await admin.get(`${v.url}/setup`);
    expect(empty.status).toBe(200);
    expect(empty.body.lastPlatformChange).toBeNull();
    expect(empty.body.staff).toMatchObject({ OWNER: 1, WAITER: 2 });

    expect((await admin.post(`${v.url}/tables`).set(browser).send({ number: 'O1' })).status).toBe(
      201,
    );
    // A later change by the owner (pausing the venue's ordering) is not the platform's.
    const owner = await signIn(t, v.owner.email);
    const current = await owner.get(v.url);
    expect(
      (
        await owner
          .put(`${v.url}/ordering`)
          .set(browser)
          .set('If-Match', `"${String(current.body.version as number)}"`)
          .send({ orderingEnabled: false })
      ).status,
    ).toBe(200);
    const after = await admin.get(`${v.url}/setup`);
    // A new table comes with its QR code: that is the last thing the platform did.
    expect(after.body.lastPlatformChange).toMatchObject({
      action: 'qr.created',
      entityType: 'qr_code',
      actorName: 'Platform',
    });
    expect(after.body.tables.total).toBeGreaterThanOrEqual(1);
    // The platform's console only (A-213): the owner sees the venue itself, not this checklist.
    expect((await owner.get(`${v.url}/setup`)).status).toBe(403);
    const waiter = await signIn(t, v.waiter.email);
    expect((await waiter.get(`${v.url}/setup`)).status).toBe(403);
  });

  it("the owner's audit log names the platform's changes: actor PLATFORM with the administrator's name", async () => {
    const v = await venue();
    await admin.post(`${v.url}/tables`).set(browser).send({ number: 'A1' });
    const owner = await signIn(t, v.owner.email);
    const audit = await owner.get(`${v.url}/audit`).query({ action: 'table' });
    expect(audit.status).toBe(200);
    expect(audit.body.items[0]).toMatchObject({
      action: 'table.created',
      actorType: 'PLATFORM',
      actor: { id: adminId, name: 'Platform' },
    });
  });
});

describe('with MFA enforced, as in production', () => {
  const mfa = appInHooks({ database: 'platform_setup_mfa', mfaEnforcement: true });

  it('no second factor, no setup: 403 MFA_REQUIRED; after enrolling it works', async () => {
    const app = mfa();
    const v = await createVenue(app, 'Mfa');
    const agent = await signIn(app, v.platform.email);
    const refused = await agent.get(`${API}/venues/${v.venueId}/menu`);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('MFA_REQUIRED');

    const start = await agent.post(`${API}/auth/mfa/enroll/start`).set(browser);
    const confirm = await agent
      .post(`${API}/auth/mfa/enroll/confirm`)
      .set(browser)
      .send({ code: totpCode(app, start.body.secret as string) });
    expect(confirm.status).toBe(200);
    expect((await agent.get(`${API}/venues/${v.venueId}/menu`)).status).toBe(200);
  });
});
