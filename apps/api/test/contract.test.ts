import {
  announcedUploadSchema,
  categoryViewSchema,
  createdTableSchema,
  createdVenueSchema,
  createdInvitationSchema,
  invitationViewSchema,
  mediaPageSchema,
  mediaViewSchema,
  memberChangeSchema,
  memberViewSchema,
  modifierGroupViewSchema,
  modifierViewSchema,
  newQrCodeViewSchema,
  platformVenueSchema,
  productViewSchema,
  staffMenuSchema,
  tableQrViewSchema,
  tableViewSchema,
  eventPageSchema,
  guestMenuSchema,
  guestOrderListSchema,
  guestOrderViewSchema,
  guestSessionViewSchema,
  guestVenueSchema,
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
import { type ZodType, z } from 'zod';
import {
  API,
  PASSWORD,
  type TestApp,
  browser,
  createTestApp,
  IMAGE_TYPE,
  createTable,
  createUser,
  sampleImage,
  createVenue,
  placeOrder,
  scan,
  seatGuest,
  setupAgent,
  signIn,
  tokenFromLastEmail,
  totpCode,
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

function conforms(schema: ZodType, body: unknown): void {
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

    const guest = await seatGuest(t, venue.venueId);
    const placed = await placeOrder(guest.agent, {
      items: [{ productId: venue.productId, quantity: 2, modifierIds: [venue.modifierId] }],
      guestNote: 'Bez šećera',
      expectedTotal: 560,
    });
    expect(placed.status).toBe(201);
    const id = placed.body.id as string;
    const path = `${API}/venues/${venue.venueId}/orders/${id}`;

    // An escalation written before A-213 (history; nothing writes new ones).
    await t.db.owner.query(
      `INSERT INTO order_escalations (order_id, venue_id, escalated_at) VALUES ($1, $2, now())`,
      [id, venue.venueId],
    );

    const change = await owner
      .post(`${path}/transitions`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CANCELLED', reasonCode: 'ASK_STAFF' });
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
    const table = await createTable(await setupAgent(t), venue.venueId);
    const guest = t.request();
    const started = await scan(t, table.token, guest);
    expect(started.status).toBe(201);
    conforms(guestSessionViewSchema, started.body);
    // Scanning the same code again answers 200 with the same view.
    const again = await scan(t, table.token, guest);
    expect(again.status).toBe(200);
    conforms(guestSessionViewSchema, again.body);
    conforms(guestSessionViewSchema, (await guest.get(`${API}/guest/session`)).body);
    // A-218: who runs the venue, for the privacy page; what is not filled in is null.
    const whose = await guest.get(`${API}/guest/venue`);
    conforms(guestVenueSchema, whose.body);
    expect(whose.body).toMatchObject({ legalName: null, oib: null, contactEmail: null });
    await t.db.owner.query(
      `UPDATE venues SET legal_name = 'Obrt Test', city = 'Zagreb' WHERE id = $1`,
      [venue.venueId],
    );
    expect((await guest.get(`${API}/guest/venue`)).body).toMatchObject({
      legalName: 'Obrt Test',
      city: 'Zagreb',
    });
    expect((await t.request().get(`${API}/guest/venue`)).status).toBe(401);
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

  it('venue administration: tables, QR codes, images, menu, members, settings, platform', async () => {
    const venue = await createVenue(t, 'ContractAdmin');
    // A-213: setting a venue up is the platform's.
    const setup = await signIn(t, venue.platform.email);
    const base = `${API}/venues/${venue.venueId}`;
    const etag = async (path: string) => (await setup.get(path)).headers.etag ?? '';
    const patch = async (path: string, body: Record<string, unknown>) =>
      setup
        .patch(path)
        .set(browser)
        .set('If-Match', await etag(path))
        .send(body);

    // Tables and QR codes.
    const created = await setup.post(`${base}/tables`).set(browser).send({ number: '42' });
    expect(created.status).toBe(201);
    conforms(createdTableSchema, created.body);
    const tablePath = `${base}/tables/${created.body.table.id as string}`;
    conforms(z.array(tableViewSchema), (await setup.get(`${base}/tables`)).body);
    conforms(tableViewSchema, (await setup.get(tablePath)).body);
    conforms(tableViewSchema, (await patch(tablePath, { name: 'Terasa' })).body);
    conforms(tableQrViewSchema, (await setup.get(`${tablePath}/qr`)).body);
    const rotated = await setup
      .post(`${tablePath}/qr/rotate`)
      .set(browser)
      .set('If-Match', await etag(`${tablePath}/qr`))
      .send({ graceMinutes: 10 });
    expect(rotated.status).toBe(201);
    conforms(newQrCodeViewSchema, rotated.body);
    conforms(tableQrViewSchema, (await setup.get(`${tablePath}/qr`)).body);

    // Images.
    const bytes = await sampleImage();
    const announced = await setup
      .post(`${base}/media`)
      .set(browser)
      .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: bytes.length });
    expect(announced.status).toBe(201);
    conforms(announcedUploadSchema, announced.body);
    const mediaId = announced.body.media.id as string;
    await setup
      .put(announced.body.upload.url as string)
      .set(browser)
      .set(announced.body.upload.headers as Record<string, string>)
      .send(bytes);
    const completed = await setup.post(`${base}/media/${mediaId}/complete`).set(browser);
    conforms(mediaViewSchema, completed.body);
    conforms(mediaViewSchema, (await setup.get(`${base}/media/${mediaId}`)).body);
    conforms(mediaPageSchema, (await setup.get(`${base}/media`)).body);

    // Menu.
    const category = await setup
      .post(`${base}/categories`)
      .set(browser)
      .send({ name: { hr: 'Čajevi', en: 'Teas' } });
    conforms(categoryViewSchema, category.body);
    const categoryPath = `${base}/categories/${category.body.id as string}`;
    conforms(categoryViewSchema, (await setup.get(categoryPath)).body);
    conforms(categoryViewSchema, (await patch(categoryPath, { sortOrder: 5 })).body);
    conforms(z.array(categoryViewSchema), (await setup.get(`${base}/categories`)).body);
    const group = await setup
      .post(`${base}/modifier-groups`)
      .set(browser)
      .send({ name: { hr: 'Med' }, minSelect: 0, maxSelect: 1 });
    conforms(modifierGroupViewSchema, group.body);
    const groupPath = `${base}/modifier-groups/${group.body.id as string}`;
    const modifier = await setup
      .post(`${groupPath}/modifiers`)
      .set(browser)
      .send({ name: { hr: 'Žlica meda' }, priceDeltaGross: 30 });
    conforms(modifierViewSchema, modifier.body);
    const modifierPath = `${groupPath}/modifiers/${modifier.body.id as string}`;
    conforms(modifierViewSchema, (await setup.get(modifierPath)).body);
    conforms(modifierViewSchema, (await patch(modifierPath, { priceDeltaGross: 40 })).body);
    conforms(modifierGroupViewSchema, (await setup.get(groupPath)).body);
    conforms(modifierGroupViewSchema, (await patch(groupPath, { maxSelect: 2 })).body);
    conforms(z.array(modifierGroupViewSchema), (await setup.get(`${base}/modifier-groups`)).body);
    const product = await setup
      .post(`${base}/products`)
      .set(browser)
      .send({
        categoryId: category.body.id,
        name: { hr: 'Čaj od mente' },
        description: { hr: 'Svježa menta' },
        priceGross: 220,
        imageId: mediaId,
        modifierGroupIds: [group.body.id],
      });
    expect(product.status).toBe(201);
    conforms(productViewSchema, product.body);
    const productPath = `${base}/products/${product.body.id as string}`;
    conforms(productViewSchema, (await setup.get(productPath)).body);
    conforms(productViewSchema, (await patch(productPath, { available: false })).body);
    conforms(z.array(productViewSchema), (await setup.get(`${base}/products`)).body);
    conforms(staffMenuSchema, (await setup.get(`${base}/menu`)).body);

    // Members and invitations.
    conforms(z.array(memberViewSchema), (await setup.get(`${base}/members`)).body);
    const changed = await setup
      .patch(`${base}/members/${venue.secondWaiterMemberId}`)
      .set(browser)
      .send({ status: 'DISABLED' });
    expect(changed.status).toBe(200);
    conforms(memberChangeSchema, changed.body);
    const invited = await setup
      .post(`${base}/invitations`)
      .set(browser)
      .send({ email: 'new-waiter@example.test', roles: ['WAITER'], sendEmail: true });
    expect(invited.status).toBe(201);
    conforms(createdInvitationSchema, invited.body);
    conforms(z.array(invitationViewSchema), (await setup.get(`${base}/invitations`)).body);

    // Settings.
    conforms(venueViewSchema, (await patch(base, { unacknowledgedAlertSeconds: 90 })).body);

    // Accepting an invitation as an existing, signed-in user.
    const existing = await createUser(t, 'existing-contract@example.test');
    await setup
      .post(`${base}/invitations`)
      .set(browser)
      .send({ email: existing.email, roles: ['WAITER'], sendEmail: true });
    await t.drain();
    const token = tokenFromLastEmail(t, existing.email);
    const asExisting = await signIn(t, existing.email);
    const accepted = await asExisting
      .post(`${API}/auth/invitations/accept-existing`)
      .set(browser)
      .send({ token });
    expect(accepted.status).toBe(200);
    conforms(meViewSchema, accepted.body);

    // The owner's own changes (A-213): a price, and stopping QR ordering.
    const owner = await signIn(t, venue.owner.email);
    const priced = await owner
      .put(`${productPath}/price`)
      .set(browser)
      .set('If-Match', await etag(productPath))
      .send({ priceGross: 330 });
    expect(priced.status).toBe(200);
    conforms(productViewSchema, priced.body);
    const based = await owner
      .put(`${productPath}/base-price`)
      .set(browser)
      .set('If-Match', await etag(productPath))
      .send({ basePriceGross: 310 });
    expect(based.status).toBe(200);
    conforms(productViewSchema, based.body);
    const dated = await owner
      .put(`${base}/base-price-date`)
      .set(browser)
      .set('If-Match', await etag(base))
      .send({ basePriceReferenceDate: '2025-05-02' });
    expect(dated.status).toBe(200);
    conforms(venueViewSchema, dated.body);
    const stopped = await owner
      .put(`${base}/ordering`)
      .set(browser)
      .set('If-Match', await etag(base))
      .send({ orderingEnabled: false });
    expect(stopped.status).toBe(200);
    conforms(venueViewSchema, stopped.body);

    // Platform.
    const platform = setup;
    const newVenue = await platform
      .post(`${API}/platform/venues`)
      .set(browser)
      .send({ name: 'Novi bar', ownerEmail: 'owner-novi@example.test' });
    expect(newVenue.status).toBe(201);
    conforms(createdVenueSchema, newVenue.body);
    conforms(z.array(platformVenueSchema), (await platform.get(`${API}/platform/venues`)).body);
  }, 60_000);
});
