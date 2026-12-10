import { uuidv7 } from '@tableflow/shared';
import {
  announcedCatalogImageSchema,
  catalogCategoryViewSchema,
  catalogImageViewSchema,
  catalogItemViewSchema,
  catalogViewSchema,
} from '@tableflow/validation';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RouteInfo, listRoutes } from '../src/common/security/route-catalog.ts';
import {
  API,
  IMAGE_TYPE,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTestApp,
  createUser,
  createVenue,
  sampleImage,
  signIn,
} from './support/harness.ts';

/**
 * The platform's product catalogue (A-194 b): categories, items and pictures,
 * entered by a platform administrator. Nobody else reaches it.
 */

let t: TestApp;
let admin: supertest.Agent;
let adminId: string;
let venue: VenueWithUsers;
const BASE = `${API}/platform/catalog`;

beforeAll(async () => {
  t = await createTestApp({ database: 'catalog' });
  const user = await createUser(t, 'katalog@example.test', 'Katalog', { platformAdmin: true });
  adminId = user.id;
  admin = await signIn(t, user.email);
  venue = await createVenue(t, 'Kat');
});

afterAll(async () => {
  await t.close();
});

const createCategory = (name: string, id = uuidv7()) =>
  admin
    .post(`${BASE}/categories`)
    .set(browser)
    .send({ id, name: { hr: name } });

const createItem = (categoryId: string, name: string, extra: Record<string, unknown> = {}) =>
  admin
    .post(`${BASE}/items`)
    .set(browser)
    .send({ id: uuidv7(), categoryId, name: { hr: name }, ...extra });

/** Announce, send, complete: answers the completion's response. */
async function uploadPicture(
  bytes: Buffer,
  contentType: string = IMAGE_TYPE.jpeg,
  rightsNote = 'Vlastita fotografija, 2026.',
): Promise<supertest.Response> {
  const announced = await admin
    .post(`${BASE}/images`)
    .set(browser)
    .send({ contentType, sizeBytes: bytes.length, rightsNote, rightsConfirmed: true });
  expect(announced.status, JSON.stringify(announced.body)).toBe(201);
  const { image, upload } = announced.body as {
    image: { id: string };
    upload: { url: string; headers: Record<string, string> };
  };
  const sent = await admin.put(upload.url).set(browser).set(upload.headers).send(bytes);
  expect(sent.status, JSON.stringify(sent.body)).toBe(204);
  return admin.post(`${BASE}/images/${image.id}/complete`).set(browser);
}

describe('categories and items', () => {
  it('are created once by their id, renamed with If-Match and removed softly', async () => {
    const id = uuidv7();
    const created = await createCategory('Sokovi', id);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.headers.etag).toBe('"0"');
    expect(created.body).toMatchObject({ id, name: { hr: 'Sokovi' }, version: 0 });

    // A lost answer: the same id and body is the same category.
    const again = await createCategory('Sokovi', id);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(id);
    // The same id with another body is not a repeat.
    const other = await createCategory('Pivo', id);
    expect(other.status).toBe(409);
    expect(other.body.error.details).toEqual({ reason: 'id_taken' });
    // The same name in other spelling is the same name.
    const twin = await createCategory('  SOKOVI ');
    expect(twin.status).toBe(409);
    expect(twin.body.error.details).toEqual({ reason: 'name_taken' });

    const stale = await admin
      .patch(`${BASE}/categories/${id}`)
      .set(browser)
      .set('If-Match', '"7"')
      .send({ name: { hr: 'Sokovi i vode' } });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    const renamed = await admin
      .patch(`${BASE}/categories/${id}`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ name: { hr: 'Sokovi i vode', en: 'Juices and water' } });
    expect(renamed.status).toBe(200);
    expect(renamed.headers.etag).toBe('"1"');

    const item = await createItem(id, 'Hidra 0,5 l', {
      description: { hr: 'Negazirana' },
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    const twinItem = await createItem(id, 'hidra 0,5 L');
    expect(twinItem.body.error.details).toEqual({ reason: 'name_taken' });
    const unknownCategory = await createItem(uuidv7(), 'Nigdje');
    expect(unknownCategory.status).toBe(422);
    expect(unknownCategory.body.error.details.issues[0].path).toBe('categoryId');

    const listed = await admin.get(BASE);
    expect(listed.status).toBe(200);
    expect((listed.body.items as { id: string }[]).map((entry) => entry.id)).toContain(
      item.body.id,
    );

    const notEmpty = await admin
      .delete(`${BASE}/categories/${id}`)
      .set(browser)
      .set('If-Match', '"1"');
    expect(notEmpty.status).toBe(409);
    expect(notEmpty.body.error.details).toEqual({ reason: 'category_not_empty' });
    const removedItem = await admin
      .delete(`${BASE}/items/${item.body.id as string}`)
      .set(browser)
      .set('If-Match', '"0"');
    expect(removedItem.status).toBe(204);
    expect(((await admin.get(BASE)).body.items as { id: string }[]).map((e) => e.id)).not.toContain(
      item.body.id,
    );
    const removed = await admin
      .delete(`${BASE}/categories/${id}`)
      .set(browser)
      .set('If-Match', '"1"');
    expect(removed.status).toBe(204);
    // A removed name is free again.
    expect((await createCategory('Sokovi i vode')).status).toBe(201);
  });
});

describe('pictures', () => {
  it('are announced with the right to use them, re-encoded to WebP and never taken as SVG', async () => {
    const bytes = await sampleImage('jpeg', 400, 300);
    const noRights = await admin
      .post(`${BASE}/images`)
      .set(browser)
      .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: bytes.length, rightsConfirmed: true });
    expect(noRights.status).toBe(422);
    expect(noRights.body.error.details.issues[0].path).toBe('rightsNote');
    // A-218: the note alone is not enough, the right must be confirmed too.
    const unconfirmed = await admin
      .post(`${BASE}/images`)
      .set(browser)
      .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: bytes.length, rightsNote: 'Vlastita' });
    expect(unconfirmed.status).toBe(422);
    expect(unconfirmed.body.error.details.issues[0].path).toBe('rightsConfirmed');

    const done = await uploadPicture(bytes);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({
      status: 'READY',
      contentType: 'image/webp',
      rightsNote: 'Vlastita fotografija, 2026.',
    });
    const content = await admin.get(
      `${API}${(done.body.contentPath as string).replace('/api/v1', '')}`,
    );
    expect(content.status).toBe(200);
    expect(content.headers['content-type']).toBe('image/webp');

    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
    );
    const refused = await uploadPicture(svg, IMAGE_TYPE.png);
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.reason).toBe('image_rejected');
  });

  it("an item's new picture is audited with the right to use it", async () => {
    const category = await createCategory('Slike');
    const first = await uploadPicture(await sampleImage('png', 200, 200), IMAGE_TYPE.png);
    const second = await uploadPicture(
      await sampleImage('webp', 240, 240),
      IMAGE_TYPE.webp,
      'Licenca proizvođača, ugovor 12/2026',
    );
    const item = await createItem(category.body.id as string, 'Cedevita 0,5 l', {
      imageId: first.body.id,
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    expect(item.body.imagePath).toBe(
      `/api/v1/platform/catalog/images/${first.body.id as string}/content`,
    );

    const changed = await admin
      .patch(`${BASE}/items/${item.body.id as string}`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ imageId: second.body.id });
    expect(changed.status).toBe(200);
    const audit = await t.db.owner.query<{ before: unknown; after: unknown }>(
      `SELECT before, after FROM audit_logs WHERE action = 'catalog.item_updated' AND entity_id = $1`,
      [item.body.id],
    );
    expect(audit.rows).toEqual([
      {
        before: { image_id: first.body.id },
        after: {
          image_id: second.body.id,
          image_rights_note: 'Licenca proizvođača, ugovor 12/2026',
        },
      },
    ]);
  });
});

describe('the answers match their schemas (contract)', () => {
  it('catalogue, category, item, announced and completed picture', async () => {
    const category = await createCategory('Ugovor');
    catalogCategoryViewSchema.parse(category.body);
    const bytes = await sampleImage('jpeg', 100, 100);
    const announced = await admin.post(`${BASE}/images`).set(browser).send({
      contentType: IMAGE_TYPE.jpeg,
      sizeBytes: bytes.length,
      rightsNote: 'Vlastita',
      rightsConfirmed: true,
    });
    announcedCatalogImageSchema.parse(announced.body);
    const done = await uploadPicture(bytes);
    catalogImageViewSchema.parse(done.body);
    const item = await createItem(category.body.id as string, 'Ugovorni sok', {
      imageId: done.body.id,
      description: { hr: 'Opis' },
    });
    catalogItemViewSchema.parse(item.body);
    catalogViewSchema.parse((await admin.get(BASE)).body);
  });
});

describe('who reaches it', () => {
  it('every change is audited with no venue, as the platform', async () => {
    const rows = await t.db.owner.query<{
      venue_id: string | null;
      actor_type: string;
      actor_user_id: string;
    }>(
      `SELECT DISTINCT venue_id, actor_type, actor_user_id FROM audit_logs WHERE action LIKE 'catalog.%'`,
    );
    expect(rows.rows).toEqual([{ venue_id: null, actor_type: 'PLATFORM', actor_user_id: adminId }]);
  });

  it('owners and waiters get 403 on every catalogue route', async () => {
    const routes = listRoutes(t.app).filter((route) => route.path.startsWith('/platform/catalog'));
    expect(routes.length).toBe(11);
    for (const email of [venue.owner.email, venue.secondWaiter.email, venue.waiter.email]) {
      const agent = await signIn(t, email);
      for (const route of routes) {
        const response = await call(agent, route);
        expect(response.status, `${email} ${route.method} ${route.path}`).toBe(403);
        expect(response.body.error.code).toBe('FORBIDDEN');
      }
    }
  });
});

const RANDOM_ID = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';
const call = (agent: supertest.Agent, route: RouteInfo) => {
  const url = `${API}${route.path.replace(/:[A-Za-z]+/g, RANDOM_ID)}`;
  const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
  const request = agent[method](url).set(browser);
  return route.method === 'GET' ? request : request.send({});
};

describe('with the second factor enforced (as in production)', () => {
  let strict: TestApp;
  beforeAll(async () => {
    strict = await createTestApp({ database: 'catalog_mfa', mfaEnforcement: true });
  });
  afterAll(async () => {
    await strict.close();
  });

  it('a platform administrator without a factor gets 403 MFA_REQUIRED on every catalogue route', async () => {
    const user = await createUser(strict, 'katalog-mfa@example.test', 'Katalog', {
      platformAdmin: true,
    });
    const agent = await signIn(strict, user.email);
    const routes = listRoutes(strict.app).filter((route) =>
      route.path.startsWith('/platform/catalog'),
    );
    expect(routes.length).toBe(11);
    for (const route of routes) {
      const response = await call(agent, route);
      expect(response.status, `${route.method} ${route.path}`).toBe(403);
      expect(response.body.error, `${route.method} ${route.path}`).toMatchObject({
        code: 'MFA_REQUIRED',
        details: { mfa_state: 'ENROLLMENT_REQUIRED' },
      });
    }
  });
});
