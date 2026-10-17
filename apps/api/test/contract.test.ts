import {
  eventPageSchema,
  guestMenuSchema,
  guestOrderListSchema,
  guestOrderViewSchema,
  guestSessionViewSchema,
  meViewSchema,
  membershipViewSchema,
  mfaEnrollmentSchema,
  orderChangeSchema,
  orderPageSchema,
  recoveryCodesSchema,
  staffOrderViewSchema,
  venueViewSchema,
} from '@tableflow/validation';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ZodTypeAny } from 'zod';
import { z } from 'zod';
import {
  API,
  PASSWORD,
  type TestApp,
  browser,
  createTestApp,
  createTable,
  createVenue,
  placeOrder,
  scan,
  seatGuest,
  signIn,
  totpCode,
  escalateWhenDue,
} from './support/harness.ts';

/**
 * Contract: the documented response schemas (OpenAPI, and through it the web
 * app's client types) match what the API really sends. The schemas are
 * strict, so an undocumented field fails here too.
 */

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ database: 'contract' });
});

afterAll(async () => {
  await t.close();
});

function conforms(schema: ZodTypeAny, body: unknown): void {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new Error(
      `response does not match its schema:\n${JSON.stringify(result.error.issues, null, 2)}`,
    );
  }
}

describe('responses match their documented schemas', () => {
  it('auth: login, me, MFA enrolment', async () => {
    const venue = await createVenue(t, 'Contract');
    const agent = t.request();
    const login = await agent
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: venue.owner.email, password: PASSWORD });
    expect(login.status).toBe(200);
    conforms(meViewSchema, login.body);
    conforms(meViewSchema, (await agent.get(`${API}/auth/me`)).body);

    const start = await agent.post(`${API}/auth/mfa/enroll/start`).set(browser);
    expect(start.status).toBe(200);
    conforms(mfaEnrollmentSchema, start.body);
    const confirm = await agent
      .post(`${API}/auth/mfa/enroll/confirm`)
      .set(browser)
      .send({ code: totpCode(t, start.body.secret as string) });
    expect(confirm.status).toBe(200);
    conforms(recoveryCodesSchema, confirm.body);
  });

  it('venues and orders, with every optional part present', async () => {
    const venue = await createVenue(t, 'ContractOrders');
    const owner = await signIn(t, venue.owner.email);
    conforms(z.array(membershipViewSchema), (await owner.get(`${API}/venues`)).body);
    conforms(venueViewSchema, (await owner.get(`${API}/venues/${venue.venueId}`)).body);

    const guest = await seatGuest(t, owner, venue.venueId);
    const placed = await placeOrder(guest.agent, {
      items: [{ productId: venue.productId, quantity: 2, modifierIds: [venue.modifierId] }],
      guestNote: 'Bez šećera',
      expectedTotal: 560,
    });
    expect(placed.status).toBe(201);
    const id = placed.body.id as string;
    const path = `${API}/venues/${venue.venueId}/orders/${id}`;

    await t.db.owner.query('UPDATE venues SET unacknowledged_alert_seconds = 10 WHERE id = $1', [
      venue.venueId,
    ]);
    await escalateWhenDue(t, id);

    const change = await owner
      .post(`${path}/transitions`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CANCELLED' });
    expect(change.status).toBe(200);
    conforms(orderChangeSchema, change.body);

    const detail = await owner.get(path);
    conforms(staffOrderViewSchema, detail.body);
    expect(detail.body.history).toHaveLength(2);
    expect(detail.body.escalatedAt).not.toBeNull();
    expect(detail.body.acknowledgedBy).not.toBeNull();

    const page = await owner.get(`${API}/venues/${venue.venueId}/orders?limit=1`);
    conforms(orderPageSchema, page.body);
    conforms(
      eventPageSchema,
      (await owner.get(`${API}/venues/${venue.venueId}/events?after=0`)).body,
    );
  }, 30_000);

  it('guest: session, menu, placing and following orders', async () => {
    const venue = await createVenue(t, 'ContractGuest');
    const owner = await signIn(t, venue.owner.email);
    const table = await createTable(owner, venue.venueId);
    const guest = t.request();
    const started = await scan(t, table.token, guest);
    expect(started.status).toBe(201);
    conforms(guestSessionViewSchema, started.body);
    // Scanning the same code again answers 200 with the same view.
    const again = await scan(t, table.token, guest);
    expect(again.status).toBe(200);
    conforms(guestSessionViewSchema, again.body);
    conforms(guestSessionViewSchema, (await guest.get(`${API}/guest/session`)).body);
    const menu = await guest.get(`${API}/guest/menu`);
    conforms(guestMenuSchema, menu.body);

    const placed = await placeOrder(guest, {
      items: [{ productId: venue.productId, quantity: 2, modifierIds: [venue.modifierId] }],
      guestNote: 'Bez šećera',
      expectedTotal: 560,
    });
    expect(placed.status).toBe(201);
    conforms(guestOrderViewSchema, placed.body);
    conforms(guestOrderListSchema, (await guest.get(`${API}/guest/orders`)).body);
    conforms(
      guestOrderViewSchema,
      (await guest.get(`${API}/guest/orders/${placed.body.id as string}`)).body,
    );
  });
});
