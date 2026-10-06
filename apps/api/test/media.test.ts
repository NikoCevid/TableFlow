import { crc32, deflateSync } from 'node:zlib';
import { IMAGE_UPLOAD, MENU_LIMITS, SESSION_COOKIE_NAME, sniffImageType } from '@tableflow/shared';
import sharp from 'sharp';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IMAGE_CACHE_SECONDS } from '../src/common/http/image-response.ts';
import { mediaKey, pendingUploadKey } from '../src/infra/storage/storage-provider.ts';
import {
  API,
  IMAGE_TYPE,
  PASSWORD,
  type TestApp,
  type VenueWithUsers,
  auditActions,
  browser,
  createTestApp,
  createVenue,
  sampleImage,
  sessionCookieOf,
  signIn,
  uploadImage,
  waitForBlockedStatement,
} from './support/harness.ts';

let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let owner: supertest.Agent;
let manager: supertest.Agent;
let waiter: supertest.Agent;
let kitchen: supertest.Agent;
let otherOwner: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'media' });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  owner = await signIn(t, a.owner.email);
  manager = await signIn(t, a.manager.email);
  waiter = await signIn(t, a.waiter.email);
  kitchen = await signIn(t, a.kitchen.email);
  otherOwner = await signIn(t, b.owner.email);
});

afterAll(async () => {
  await t.close();
});

const mediaUrl = (venueId = a.venueId) => `${API}/venues/${venueId}/media`;

interface Announced {
  readonly media: { id: string; status: string; contentPath: string | null };
  readonly upload: {
    via: string;
    url: string;
    method: string;
    headers: Record<string, string>;
    expiresAt: string;
  };
}

const announce = (agent: supertest.Agent, body: Record<string, unknown>, venueId = a.venueId) =>
  agent.post(mediaUrl(venueId)).set(browser).send(body);

/** Announces an upload of `bytes` as `contentType` and returns the announcement. */
async function announced(
  agent: supertest.Agent,
  bytes: Buffer,
  contentType: string = IMAGE_TYPE.jpeg,
  venueId = a.venueId,
): Promise<Announced> {
  const response = await announce(agent, { contentType, sizeBytes: bytes.length }, venueId);
  expect(response.status).toBe(201);
  return response.body as Announced;
}

const put = (
  agent: supertest.Agent,
  mediaId: string,
  bytes: Buffer,
  contentType: string = IMAGE_TYPE.jpeg,
  venueId = a.venueId,
) =>
  agent
    .put(`${mediaUrl(venueId)}/${mediaId}/content`)
    .set(browser)
    .set('Content-Type', contentType)
    .send(bytes);

const complete = (agent: supertest.Agent, mediaId: string, venueId = a.venueId) =>
  agent.post(`${mediaUrl(venueId)}/${mediaId}/complete`).set(browser);

const remove = (agent: supertest.Agent, mediaId: string, venueId = a.venueId) =>
  agent.delete(`${mediaUrl(venueId)}/${mediaId}`).set(browser);

/** Announces and sends `bytes` (declared as `contentType`), without completing. */
async function sent(
  agent: supertest.Agent,
  bytes: Buffer,
  contentType: string = IMAGE_TYPE.jpeg,
): Promise<string> {
  const { media } = await announced(agent, bytes, contentType);
  expect((await put(agent, media.id, bytes, contentType)).status).toBe(204);
  return media.id;
}

async function rowOf(mediaId: string) {
  const result = await t.db.owner.query<{
    status: string;
    storage_key: string;
    content_type: string;
    size_bytes: number;
    width: number | null;
    height: number | null;
    deleted_at: Date | null;
    created_by_user_id: string | null;
  }>(`SELECT * FROM media_assets WHERE id = $1`, [mediaId]);
  const row = result.rows[0];
  if (row === undefined) throw new Error('no such media asset');
  return row;
}

const auditOf = (mediaId: string) => auditActions(t, 'entity_id = $1', [mediaId]);

/** A structurally valid PNG that claims an enormous size. */
function pngBomb(): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(50_000, 0);
  header.writeUInt32BE(50_000, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(1000))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('uploading an image', () => {
  it('announce, send, complete: the image becomes READY and is served as WebP', async () => {
    const original = await sharp({
      create: { width: 2400, height: 1200, channels: 3, background: { r: 10, g: 200, b: 90 } },
    })
      .withExif({ IFD0: { Make: 'SecretCameraMaker' } })
      .jpeg()
      .toBuffer();
    expect(original.includes('SecretCameraMaker')).toBe(true);

    const { media, upload } = await announced(owner, original);
    expect(media).toMatchObject({
      status: 'PENDING',
      contentType: 'image/jpeg',
      sizeBytes: original.length,
      width: null,
      height: null,
      contentPath: null,
    });
    expect(upload).toMatchObject({
      via: 'api',
      url: `${mediaUrl()}/${media.id}/content`,
      method: 'PUT',
      headers: { 'content-type': 'image/jpeg' },
    });
    // The test clock moves a little with every reading.
    const window = new Date(upload.expiresAt).getTime() - t.clock.now().getTime();
    expect(window).toBeGreaterThan((IMAGE_UPLOAD.uploadUrlTtlSeconds - 5) * 1000);
    expect(window).toBeLessThanOrEqual(IMAGE_UPLOAD.uploadUrlTtlSeconds * 1000);
    // Announced, not uploaded: nothing can be fetched and nothing is stored.
    expect((await owner.get(`${mediaUrl()}/${media.id}/content`)).status).toBe(404);
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);

    const uploaded = await owner.put(upload.url).set(browser).set(upload.headers).send(original);
    expect(uploaded.status).toBe(204);
    // The upload sits under the prefix that is never served.
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(true);
    expect((await owner.get(`${mediaUrl()}/${media.id}/content`)).status).toBe(404);
    expect((await owner.get(`${mediaUrl()}/${media.id}`)).body).toMatchObject({
      status: 'PENDING',
    });

    const completed = await complete(owner, media.id);
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({
      id: media.id,
      status: 'READY',
      contentType: 'image/webp',
      width: 1600,
      height: 800,
      contentPath: `${mediaUrl()}/${media.id}/content`,
    });
    expect(Object.keys(completed.body as object).sort()).toEqual([
      'contentPath',
      'contentType',
      'createdAt',
      'height',
      'id',
      'sizeBytes',
      'status',
      'width',
    ]);

    const row = await rowOf(media.id);
    expect(row).toMatchObject({
      status: 'READY',
      storage_key: mediaKey(a.venueId, media.id),
      content_type: 'image/webp',
      width: 1600,
      height: 800,
      deleted_at: null,
      created_by_user_id: a.owner.id,
    });
    // The original is gone; only the re-encoded file is kept.
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);
    const stored = t.storage.objects.get(mediaKey(a.venueId, media.id));
    expect(stored?.body.length).toBe(row.size_bytes);
    expect(stored?.body.includes('SecretCameraMaker')).toBe(false);

    const served = await owner.get(`${mediaUrl()}/${media.id}/content`).buffer(true);
    expect(served.status).toBe(200);
    const bytes = served.body as Buffer;
    expect(sniffImageType(bytes)).toBe('image/webp');
    expect(bytes.equals(stored?.body ?? Buffer.alloc(0))).toBe(true);
    expect(served.headers['content-type']).toBe('image/webp');
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(served.headers['content-security-policy']).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
    expect(served.headers['content-disposition']).toBe('inline');
    expect(served.headers['cache-control']).toBe(
      `private, max-age=${String(IMAGE_CACHE_SECONDS)}, immutable`,
    );

    expect(await auditOf(media.id)).toEqual(['media.uploaded']);
  });

  it.each(['jpeg', 'png', 'webp'] as const)('accepts %s', async (format) => {
    const image = await uploadImage(
      owner,
      a.venueId,
      await sampleImage(format),
      IMAGE_TYPE[format],
    );
    expect((await rowOf(image.id)).content_type).toBe('image/webp');
  });

  it('a manager can upload; the type that matters is the content, not the announcement', async () => {
    // Announced as PNG, really a JPEG: both are acceptable images.
    const image = await uploadImage(manager, a.venueId, await sampleImage('jpeg'), IMAGE_TYPE.png);
    expect(await rowOf(image.id)).toMatchObject({ status: 'READY', content_type: 'image/webp' });
  });

  it('completing twice is idempotent', async () => {
    const image = await uploadImage(owner, a.venueId);
    const again = await complete(owner, image.id);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: image.id, status: 'READY' });
    expect(await auditOf(image.id)).toEqual(['media.uploaded']);
  });

  it('two completions at once produce one READY image and one audit entry', async () => {
    const mediaId = await sent(owner, await sampleImage());
    const [first, second] = await Promise.all([
      complete(owner, mediaId),
      complete(manager, mediaId),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(first.body).toEqual(second.body);
    expect(await auditOf(mediaId)).toEqual(['media.uploaded']);
    expect((await owner.get(`${mediaUrl()}/${mediaId}/content`)).status).toBe(200);
  });

  it('the bytes can be sent again before completing; the last upload counts', async () => {
    const small = await sampleImage('jpeg', 100, 50);
    const { media } = await announced(owner, small);
    // Same size and type as announced, different picture.
    const other = Buffer.from(small);
    expect((await put(owner, media.id, small)).status).toBe(204);
    expect((await put(owner, media.id, other)).status).toBe(204);
    expect((await complete(owner, media.id)).body).toMatchObject({ width: 100, height: 50 });
    // Once READY, nothing more can be sent.
    expect((await put(owner, media.id, small)).status).toBe(404);
  });
});

describe('announcing: validation', () => {
  it.each([
    ['SVG', { contentType: 'image/svg+xml', sizeBytes: 100 }, 'contentType'],
    ['GIF', { contentType: 'image/gif', sizeBytes: 100 }, 'contentType'],
    ['no type', { sizeBytes: 100 }, 'contentType'],
    ['zero bytes', { contentType: 'image/png', sizeBytes: 0 }, 'sizeBytes'],
    ['a fractional size', { contentType: 'image/png', sizeBytes: 10.5 }, 'sizeBytes'],
    ['a size as text', { contentType: 'image/png', sizeBytes: '100' }, 'sizeBytes'],
    [
      'over the limit',
      { contentType: 'image/png', sizeBytes: IMAGE_UPLOAD.maxBytes + 1 },
      'sizeBytes',
    ],
  ])('refuses %s', async (_name, body, path) => {
    const response = await announce(owner, body);
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(response.body.error.details)).toContain(path);
  });

  it('refuses unknown fields (a client cannot choose a storage key or a venue)', async () => {
    for (const extra of [
      { storageKey: 'venues/x/media/y.webp' },
      { venueId: b.venueId },
      { status: 'READY' },
    ]) {
      const response = await announce(owner, { contentType: 'image/png', sizeBytes: 10, ...extra });
      expect(response.status).toBe(422);
    }
  });

  it('accepts exactly the size limit', async () => {
    const response = await announce(owner, {
      contentType: 'image/png',
      sizeBytes: IMAGE_UPLOAD.maxBytes,
    });
    expect(response.status).toBe(201);
  });
});

describe('sending the bytes through the API', () => {
  it('refuses a body that is not what was announced', async () => {
    const image = await sampleImage();
    const { media } = await announced(owner, image);
    const key = pendingUploadKey(a.venueId, media.id);

    const wrongType = await put(owner, media.id, image, IMAGE_TYPE.png);
    expect(wrongType.status).toBe(422);
    expect(wrongType.body.error.details).toEqual({ reason: 'upload_does_not_match_announcement' });

    const wrongSize = await put(owner, media.id, image.subarray(0, image.length - 1));
    expect(wrongSize.status).toBe(422);
    expect(wrongSize.body.error.details).toEqual({ reason: 'upload_does_not_match_announcement' });

    const larger = await put(owner, media.id, Buffer.concat([image, Buffer.from('x')]));
    expect(larger.status).toBe(422);

    const empty = await owner
      .put(`${mediaUrl()}/${media.id}/content`)
      .set(browser)
      .set('Content-Type', IMAGE_TYPE.jpeg)
      .set('Content-Length', '0');
    expect(empty.status).toBe(422);
    expect(empty.body.error.details).toEqual({ reason: 'empty_body' });

    expect(t.storage.objects.has(key)).toBe(false);
    // The announcement is still good.
    expect((await put(owner, media.id, image)).status).toBe(204);
  });

  it('refuses a body over the size limit without storing anything', async () => {
    const { media } = await announced(owner, await sampleImage());
    const response = await put(owner, media.id, Buffer.alloc(IMAGE_UPLOAD.maxBytes + 1, 1));
    expect(response.status).toBe(422);
    expect(response.body.error.details).toEqual({ reason: 'body_too_large' });
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);
  });

  it('refuses a body without a length (chunked)', async () => {
    const { media } = await announced(owner, await sampleImage());
    const login = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: a.owner.email, password: PASSWORD });
    const response = await fetch(`${t.baseUrl}${mediaUrl()}/${media.id}/content`, {
      method: 'PUT',
      headers: {
        ...browser,
        'content-type': IMAGE_TYPE.jpeg,
        cookie: `${SESSION_COOKIE_NAME}=${sessionCookieOf(login) ?? ''}`,
      },
      // A stream has no known length: the request goes out chunked.
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
      }),
      duplex: 'half',
    });
    expect(response.status).toBe(422);
    expect(((await response.json()) as { error: { details: unknown } }).error.details).toEqual({
      reason: 'content_length_required',
    });
  });

  it('a JSON body is not an upload', async () => {
    const { media } = await announced(owner, await sampleImage());
    const response = await owner
      .put(`${mediaUrl()}/${media.id}/content`)
      .set(browser)
      .send({ some: 'json' });
    expect(response.status).toBe(422);
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);
  });

  it('stops accepting bytes when the upload window has passed', async () => {
    const image = await sampleImage();
    const { media } = await announced(owner, image);
    t.clock.advance((IMAGE_UPLOAD.uploadUrlTtlSeconds - 5) * 1000);
    expect((await put(owner, media.id, image)).status).toBe(204);
    t.clock.advance(10_000);
    const late = await put(owner, media.id, image);
    expect(late.status).toBe(409);
    expect(late.body.error.details).toEqual({ reason: 'upload_expired' });
  });

  it('answers 404 for an unknown, foreign or malformed image id', async () => {
    const image = await sampleImage();
    const { media } = await announced(owner, image);
    expect((await put(owner, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07', image)).status).toBe(404);
    expect((await put(owner, 'not-a-uuid', image)).status).toBe(404);
    // The owner of venue B, inside venue B, naming an upload of venue A.
    const foreign = await put(otherOwner, media.id, image, IMAGE_TYPE.jpeg, b.venueId);
    expect(foreign.status).toBe(404);
    expect(t.storage.objects.has(pendingUploadKey(b.venueId, media.id))).toBe(false);
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);
  });

  it('needs a session, the web origin and the permission before any byte is read', async () => {
    const image = await sampleImage();
    const { media } = await announced(owner, image);
    const key = pendingUploadKey(a.venueId, media.id);

    const anonymous = await put(t.request(), media.id, image);
    expect(anonymous.status).toBe(401);
    const crossSite = await owner
      .put(`${mediaUrl()}/${media.id}/content`)
      .set('Origin', 'https://evil.example')
      .set('Content-Type', IMAGE_TYPE.jpeg)
      .send(image);
    expect(crossSite.status).toBe(403);
    expect(crossSite.body.error.code).toBe('ORIGIN_REJECTED');
    for (const agent of [waiter, kitchen]) {
      const response = await put(agent, media.id, image);
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
    }
    expect((await put(otherOwner, media.id, image)).status).toBe(404);
    expect(t.storage.objects.has(key)).toBe(false);
  });
});

describe('completing: what is refused', () => {
  it('nothing was uploaded yet: a conflict, and the announcement stays open', async () => {
    const image = await sampleImage();
    const { media } = await announced(owner, image);
    const early = await complete(owner, media.id);
    expect(early.status).toBe(409);
    expect(early.body.error.details).toEqual({ reason: 'upload_missing' });
    expect((await rowOf(media.id)).status).toBe('PENDING');
    expect((await put(owner, media.id, image)).status).toBe(204);
    expect((await complete(owner, media.id)).status).toBe(200);
  });

  it.each([
    [
      'an SVG announced as PNG',
      () =>
        Promise.resolve(
          Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
        ),
      'unsupported_type',
    ],
    [
      'HTML announced as PNG',
      () => Promise.resolve(Buffer.from('<!doctype html><script>alert(1)</script>')),
      'unsupported_type',
    ],
    [
      'a GIF announced as PNG',
      () =>
        sharp({ create: { width: 8, height: 8, channels: 3, background: '#fff' } })
          .gif()
          .toBuffer(),
      'unsupported_type',
    ],
    [
      'a JPEG signature with no image behind it',
      () =>
        Promise.resolve(
          Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('<svg/>')]),
        ),
      'corrupt',
    ],
    [
      'a truncated JPEG',
      async () => (await sampleImage('jpeg', 600, 600)).subarray(0, 700),
      'corrupt',
    ],
    ['a decompression bomb', () => Promise.resolve(pngBomb()), 'too_many_pixels'],
  ])('%s is rejected and the upload is closed', async (_name, make, why) => {
    const bytes = await make();
    const mediaId = await sent(owner, bytes, IMAGE_TYPE.png);

    const response = await complete(owner, mediaId);
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.details).toEqual({ reason: 'image_rejected', why });

    const row = await rowOf(mediaId);
    expect(row.status).toBe('REJECTED');
    expect(row.deleted_at).not.toBeNull();
    // Nothing of it is kept or served.
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, mediaId))).toBe(false);
    expect(t.storage.objects.has(mediaKey(a.venueId, mediaId))).toBe(false);
    expect((await owner.get(`${mediaUrl()}/${mediaId}`)).status).toBe(404);
    expect((await owner.get(`${mediaUrl()}/${mediaId}/content`)).status).toBe(404);
    expect((await complete(owner, mediaId)).status).toBe(404);
    expect((await put(owner, mediaId, bytes, IMAGE_TYPE.png)).status).toBe(404);
    expect(await auditOf(mediaId)).toEqual(['media.rejected']);
    const audit = await t.db.owner.query<{ after: unknown }>(
      `SELECT after FROM audit_logs WHERE entity_id = $1`,
      [mediaId],
    );
    expect(audit.rows[0]?.after).toEqual({ reason: why });
  });

  it('the decoder message never reaches the client', async () => {
    const mediaId = await sent(
      owner,
      Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('MARKER-IN-FILE')]),
    );
    const response = await complete(owner, mediaId);
    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).not.toMatch(/MARKER|vips|jpeg|buffer/i);
  });

  it('a storage failure while storing the result leaves the upload open for a retry', async () => {
    const mediaId = await sent(owner, await sampleImage());
    t.storage.failNextPut = true;
    const failed = await complete(owner, mediaId);
    expect(failed.status).toBe(500);
    expect(failed.body.error.code).toBe('INTERNAL_ERROR');
    expect((await rowOf(mediaId)).status).toBe('PENDING');
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, mediaId))).toBe(true);
    expect((await complete(owner, mediaId)).status).toBe(200);
  });

  it('failing to delete the original afterwards does not fail the request', async () => {
    const mediaId = await sent(owner, await sampleImage());
    t.storage.failNextDelete = true;
    expect((await complete(owner, mediaId)).status).toBe(200);
    expect((await rowOf(mediaId)).status).toBe('READY');
  });
});

describe('object storage with pre-signed uploads', () => {
  beforeAll(() => {
    t.storage.directUploads = true;
  });
  afterAll(() => {
    t.storage.directUploads = false;
  });

  it('the announcement points at the storage, and the API takes no bytes', async () => {
    const image = await sampleImage();
    const { media, upload } = await announced(owner, image);
    expect(upload.via).toBe('storage');
    expect(upload.url).toContain(pendingUploadKey(a.venueId, media.id));
    expect(upload.headers).toEqual({
      'content-type': 'image/jpeg',
      'content-length': String(image.length),
    });

    const throughApi = await put(owner, media.id, image);
    expect(throughApi.status).toBe(409);
    expect(throughApi.body.error.details).toEqual({ reason: 'direct_upload_required' });

    // The browser PUTs to the storage; the API only ever reads it back.
    await t.storage.put(pendingUploadKey(a.venueId, media.id), image, {
      contentType: 'image/jpeg',
    });
    const completed = await complete(owner, media.id);
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({ status: 'READY', contentType: 'image/webp' });
  });

  it('whatever lands in storage is still inspected: an oversized or hostile object is rejected', async () => {
    const first = await announced(owner, await sampleImage());
    await t.storage.put(
      pendingUploadKey(a.venueId, first.media.id),
      Buffer.alloc(IMAGE_UPLOAD.maxBytes + 1, 0xff),
      { contentType: 'image/jpeg' },
    );
    const tooLarge = await complete(owner, first.media.id);
    expect(tooLarge.status).toBe(422);
    expect(tooLarge.body.error.details).toEqual({ reason: 'image_rejected', why: 'too_large' });
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, first.media.id))).toBe(false);

    const second = await announced(owner, await sampleImage());
    await t.storage.put(
      pendingUploadKey(a.venueId, second.media.id),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      // The storage reports whatever the uploader claimed.
      { contentType: 'image/jpeg' },
    );
    const hostile = await complete(owner, second.media.id);
    expect(hostile.body.error.details).toEqual({
      reason: 'image_rejected',
      why: 'unsupported_type',
    });
  });
});

describe('reading images', () => {
  it('every role of the venue can list, read and fetch; only READY images are listed', async () => {
    const image = await uploadImage(owner, a.venueId);
    const pending = await announced(owner, await sampleImage());
    for (const agent of [owner, manager, waiter, kitchen]) {
      const list = await agent.get(`${mediaUrl()}?limit=100`);
      expect(list.status).toBe(200);
      const ids = (list.body.items as { id: string }[]).map((item) => item.id);
      expect(ids).toContain(image.id);
      expect(ids).not.toContain(pending.media.id);
      expect((await agent.get(`${mediaUrl()}/${image.id}`)).status).toBe(200);
      expect((await agent.get(`${mediaUrl()}/${image.id}/content`)).status).toBe(200);
    }
  });

  it('never shows a storage key', async () => {
    const image = await uploadImage(owner, a.venueId);
    const list = await owner.get(mediaUrl());
    const one = await owner.get(`${mediaUrl()}/${image.id}`);
    for (const body of [list.body, one.body]) {
      expect(JSON.stringify(body)).not.toMatch(
        /storageKey|storage_key|venues\/[0-9a-f-]+\/media\/[0-9a-f-]+\.webp/,
      );
    }
  });

  it('pages newest first with a cursor, and each image appears exactly once', async () => {
    const venue = await createVenue(t, 'Paging');
    const agent = await signIn(t, venue.owner.email);
    // The fixture's own image is READY too.
    const uploaded: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      uploaded.push((await uploadImage(agent, venue.venueId)).id);
    }
    const expected = [...uploaded].reverse().concat(venue.mediaAssetId);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const response: supertest.Response = await agent.get(
        `${mediaUrl(venue.venueId)}?limit=4${cursor === null ? '' : `&cursor=${cursor}`}`,
      );
      expect(response.status).toBe(200);
      const body = response.body as { items: { id: string }[]; nextCursor: string | null };
      seen.push(...body.items.map((item) => item.id));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor !== null);
    expect(seen).toEqual(expected);
    expect(pages).toBe(2);

    // A page that ends exactly at the last image has no next cursor.
    const exact = await agent.get(`${mediaUrl(venue.venueId)}?limit=6`);
    expect(exact.body.items).toHaveLength(6);
    expect(exact.body.nextCursor).toBeNull();
  });

  it('refuses a bad page request', async () => {
    for (const query of ['limit=0', 'limit=101', 'limit=abc', 'cursor=not-a-uuid', 'offset=3']) {
      expect((await owner.get(`${mediaUrl()}?${query}`)).status).toBe(422);
    }
  });

  it('an image of another venue does not exist here', async () => {
    const image = await uploadImage(owner, a.venueId);
    for (const path of ['', '/content']) {
      const response = await otherOwner.get(`${mediaUrl(b.venueId)}/${image.id}${path}`);
      expect(response.status).toBe(404);
    }
    const list = await otherOwner.get(`${mediaUrl(b.venueId)}?limit=100`);
    expect((list.body.items as { id: string }[]).map((item) => item.id)).not.toContain(image.id);
    expect((await complete(otherOwner, image.id, b.venueId)).status).toBe(404);
    expect((await remove(otherOwner, image.id, b.venueId)).status).toBe(404);
    expect((await rowOf(image.id)).deleted_at).toBeNull();
  });

  it('answers 404 when the row says READY and the storage has lost the file', async () => {
    const image = await uploadImage(owner, a.venueId);
    t.storage.objects.delete(mediaKey(a.venueId, image.id));
    const response = await owner.get(`${mediaUrl()}/${image.id}/content`);
    expect(response.status).toBe(404);
    expect(response.body.error.details).toEqual({ reason: 'image_missing' });
  });

  it('serves the type the server encoded, whatever the storage says', async () => {
    const image = await uploadImage(owner, a.venueId);
    const key = mediaKey(a.venueId, image.id);
    const stored = t.storage.objects.get(key);
    t.storage.objects.set(key, { body: stored?.body ?? Buffer.alloc(0), contentType: 'text/html' });
    const response = await owner.get(`${mediaUrl()}/${image.id}/content`);
    expect(response.headers['content-type']).toBe('image/webp');
  });
});

describe('who may write', () => {
  it('waiter and kitchen cannot announce, complete or delete', async () => {
    const mediaId = await sent(owner, await sampleImage());
    for (const agent of [waiter, kitchen]) {
      expect((await announce(agent, { contentType: 'image/png', sizeBytes: 10 })).status).toBe(403);
      expect((await complete(agent, mediaId)).status).toBe(403);
      expect((await remove(agent, mediaId)).status).toBe(403);
    }
    expect((await rowOf(mediaId)).status).toBe('PENDING');
  });

  it('a manager demoted while the image is being processed does not get it through', async () => {
    const venue = await createVenue(t, 'Demoted');
    const agent = await signIn(t, venue.manager.email);
    const image = await sampleImage();
    const response = await agent
      .post(mediaUrl(venue.venueId))
      .set(browser)
      .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: image.length });
    const mediaId = (response.body as Announced).media.id;
    await agent
      .put(`${mediaUrl(venue.venueId)}/${mediaId}/content`)
      .set(browser)
      .set('Content-Type', IMAGE_TYPE.jpeg)
      .send(image);

    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM venues WHERE id = $1 FOR UPDATE', [venue.venueId]);
      const pending = agent
        .post(`${mediaUrl(venue.venueId)}/${mediaId}/complete`)
        .set(browser)
        .then((r) => r);
      // The request has processed the image and is parked at its permission re-check.
      await waitForBlockedStatement(t);
      await blocker.query(`UPDATE venue_members SET role = 'WAITER' WHERE id = $1`, [
        venue.managerMemberId,
      ]);
      await blocker.query('COMMIT');
      const result = await pending;
      expect(result.status).toBe(403);
      expect(result.body.error.details).toEqual({ reason: 'membership_changed' });
    } finally {
      blocker.release();
    }
    const row = await rowOf(mediaId);
    expect(row.status).toBe('PENDING');
    expect(await auditOf(mediaId)).toEqual([]);
    // Someone who still may can finish it.
    const venueOwner = await signIn(t, venue.owner.email);
    expect(
      (await venueOwner.post(`${mediaUrl(venue.venueId)}/${mediaId}/complete`).set(browser)).status,
    ).toBe(200);
  });
});

describe('deleting', () => {
  it('deletes a READY image: row kept as deleted, file removed, no longer served', async () => {
    const image = await uploadImage(owner, a.venueId);
    const response = await remove(manager, image.id);
    expect(response.status).toBe(204);
    const row = await rowOf(image.id);
    expect(row.status).toBe('READY');
    expect(row.deleted_at).not.toBeNull();
    expect(t.storage.objects.has(mediaKey(a.venueId, image.id))).toBe(false);
    expect((await owner.get(`${mediaUrl()}/${image.id}`)).status).toBe(404);
    expect((await owner.get(`${mediaUrl()}/${image.id}/content`)).status).toBe(404);
    expect((await remove(owner, image.id)).status).toBe(404);
    expect(await auditOf(image.id)).toEqual(['media.uploaded', 'media.deleted']);
    const list = await owner.get(`${mediaUrl()}?limit=100`);
    expect((list.body.items as { id: string }[]).map((item) => item.id)).not.toContain(image.id);
  });

  it('cancels an announced upload, together with whatever was already sent', async () => {
    const image = await sampleImage();
    const mediaId = await sent(owner, image);
    expect((await remove(owner, mediaId)).status).toBe(204);
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, mediaId))).toBe(false);
    expect((await put(owner, mediaId, image)).status).toBe(404);
    expect((await complete(owner, mediaId)).status).toBe(404);
  });

  it('refuses while a product shows the image, and allows it once the product is gone', async () => {
    // The fixture's product shows the fixture's image.
    const inUse = await remove(owner, a.mediaAssetId);
    expect(inUse.status).toBe(409);
    expect(inUse.body.error.details).toEqual({ reason: 'image_in_use' });
    expect((await rowOf(a.mediaAssetId)).deleted_at).toBeNull();
    expect(await auditOf(a.mediaAssetId)).toEqual([]);

    await t.db.owner.query(`UPDATE products SET deleted_at = now() WHERE image_id = $1`, [
      a.mediaAssetId,
    ]);
    expect((await remove(owner, a.mediaAssetId)).status).toBe(204);
  });

  it('an image deleted while it is being processed never becomes READY', async () => {
    const mediaId = await sent(owner, await sampleImage());
    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM venues WHERE id = $1 FOR UPDATE', [a.venueId]);
      const pending = complete(owner, mediaId).then((r) => r);
      await waitForBlockedStatement(t);
      // The processed file is already stored; the row does not say READY yet.
      expect(t.storage.objects.has(mediaKey(a.venueId, mediaId))).toBe(true);
      await blocker.query(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [mediaId]);
      await blocker.query('COMMIT');
      expect((await pending).status).toBe(404);
    } finally {
      blocker.release();
    }
    expect((await rowOf(mediaId)).status).toBe('PENDING');
    expect(t.storage.objects.has(mediaKey(a.venueId, mediaId))).toBe(false);
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, mediaId))).toBe(false);
    expect(await auditOf(mediaId)).toEqual([]);
  });
});

describe('limits', () => {
  it('announced uploads that nobody completed are closed after an hour and stop counting', async () => {
    const venue = await createVenue(t, 'Stale');
    const agent = await signIn(t, venue.owner.email);
    const image = await sampleImage();
    const post = () =>
      agent
        .post(mediaUrl(venue.venueId))
        .set(browser)
        .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: image.length });

    const stale = (await post()).body as Announced;
    await agent
      .put(`${mediaUrl(venue.venueId)}/${stale.media.id}/content`)
      .set(browser)
      .set('Content-Type', IMAGE_TYPE.jpeg)
      .send(image);
    t.clock.advanceMinutes(59);
    const recent = (await post()).body as Announced;
    expect((await rowOf(stale.media.id)).status).toBe('PENDING');

    t.clock.advanceMinutes(2);
    expect((await post()).status).toBe(201);
    const closed = await rowOf(stale.media.id);
    expect(closed.status).toBe('REJECTED');
    expect(closed.deleted_at).not.toBeNull();
    expect(t.storage.objects.has(pendingUploadKey(venue.venueId, stale.media.id))).toBe(false);
    // One that is not an hour old yet is left alone.
    expect((await rowOf(recent.media.id)).status).toBe('PENDING');
  });

  it('a venue cannot hold more images than the limit; deleted ones do not count', async () => {
    const venue = await createVenue(t, 'Full');
    const agent = await signIn(t, venue.owner.email);
    // The fixture has one image already.
    await t.db.owner.query(
      `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes, width, height, status)
       SELECT gen_random_uuid(), $1, 'venues/full/media/' || n || '.webp', 'image/webp', 10, 1, 1, 'READY'
         FROM generate_series(1, $2::int) AS n`,
      [venue.venueId, MENU_LIMITS.mediaAssetsPerVenue - 2],
    );
    const post = () =>
      agent
        .post(mediaUrl(venue.venueId))
        .set(browser)
        .send({ contentType: 'image/png', sizeBytes: 10 });

    const last = await post();
    expect(last.status).toBe(201);
    const full = await post();
    expect(full.status).toBe(409);
    expect(full.body.error.details).toEqual({
      reason: 'too_many_images',
      limit: MENU_LIMITS.mediaAssetsPerVenue,
    });

    const lastId = (last.body as Announced).media.id;
    expect((await agent.delete(`${mediaUrl(venue.venueId)}/${lastId}`).set(browser)).status).toBe(
      204,
    );
    expect((await post()).status).toBe(201);
    // Another venue is not affected.
    expect((await announce(owner, { contentType: 'image/png', sizeBytes: 10 })).status).toBe(201);
  });

  it('simultaneous announcements cannot exceed the limit', async () => {
    const venue = await createVenue(t, 'Race');
    const agent = await signIn(t, venue.owner.email);
    await t.db.owner.query(
      `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes, width, height, status)
       SELECT gen_random_uuid(), $1, 'venues/race/media/' || n || '.webp', 'image/webp', 10, 1, 1, 'READY'
         FROM generate_series(1, $2::int) AS n`,
      [venue.venueId, MENU_LIMITS.mediaAssetsPerVenue - 3],
    );
    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        agent
          .post(mediaUrl(venue.venueId))
          .set(browser)
          .send({ contentType: 'image/png', sizeBytes: 10 }),
      ),
    );
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([201, 201, 409, 409, 409, 409]);
  });
});

describe('rate limit', () => {
  let limited: TestApp;
  let venue: VenueWithUsers;
  let agent: supertest.Agent;

  beforeAll(async () => {
    limited = await createTestApp({
      database: 'media_limits',
      rateLimits: { mediaWritePerUser: { limit: 3, windowSeconds: 600 } },
    });
    venue = await createVenue(limited, 'L');
    agent = await signIn(limited, venue.owner.email);
  });

  afterAll(async () => {
    await limited.close();
  });

  it('announce, upload and complete share one budget per user', async () => {
    const image = await sampleImage();
    const base = `${API}/venues/${venue.venueId}/media`;
    const first = await agent
      .post(base)
      .set(browser)
      .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: image.length });
    const mediaId = (first.body as Announced).media.id;
    const second = await agent
      .put(`${base}/${mediaId}/content`)
      .set(browser)
      .set('Content-Type', IMAGE_TYPE.jpeg)
      .send(image);
    const third = await agent.post(`${base}/${mediaId}/complete`).set(browser);
    expect([first.status, second.status, third.status]).toEqual([201, 204, 200]);

    const fourth = await agent
      .post(base)
      .set(browser)
      .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: image.length });
    expect(fourth.status).toBe(429);
    expect(fourth.body.error.code).toBe('RATE_LIMITED');
    expect(fourth.headers['retry-after']).toBeDefined();
    // Reading is not limited by it, and another user has their own budget.
    expect((await agent.get(`${base}/${mediaId}/content`)).status).toBe(200);
    const other = await signIn(limited, venue.manager.email);
    expect(
      (await other.post(base).set(browser).send({ contentType: 'image/png', sizeBytes: 10 }))
        .status,
    ).toBe(201);
  });
});
