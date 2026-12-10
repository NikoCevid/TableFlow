import { crc32, deflateSync } from 'node:zlib';
import { IMAGE_UPLOAD, MENU_LIMITS, SESSION_COOKIE_NAME, sniffImageType } from '@tableflow/shared';
import sharp from 'sharp';
import supertest from 'supertest';
import { connect } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.factory.ts';
import { IMAGE_CACHE_SECONDS } from '../src/common/http/image-response.ts';
import { createLogger } from '../src/infra/logging/logger.ts';
import { MemoryRateLimiter } from '../src/infra/rate-limit/memory-rate-limiter.ts';
import { MediaService } from '../src/modules/media/media.service.ts';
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
  createUser,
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
let editor: supertest.Agent;
let admin: supertest.Agent;
let waiter: supertest.Agent;
let secondWaiter: supertest.Agent;
let otherEditor: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'media' });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  editor = await signIn(t, a.platform.email);
  admin = await signIn(t, a.platform.email);
  waiter = await signIn(t, a.waiter.email);
  secondWaiter = await signIn(t, a.secondWaiter.email);
  otherEditor = await signIn(t, b.platform.email);
});

// A platform administrator's session ends after 30 idle minutes (A-214), and
// these tests move the clock by hours: each starts signed in afresh.
beforeEach(async () => {
  admin = await signIn(t, a.platform.email);
  editor = await signIn(t, a.platform.email);
  otherEditor = await signIn(t, b.platform.email);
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
  const response = await announce(
    agent,
    { contentType, sizeBytes: bytes.length, rightsConfirmed: true },
    venueId,
  );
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

/** What happened to an image after its upload was announced (the announcement's own entry: A-218 below). */
const auditOf = (mediaId: string) =>
  auditActions(t, `entity_id = $1 AND action <> 'media.rights_confirmed'`, [mediaId]);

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

    const { media, upload } = await announced(editor, original);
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
    expect((await editor.get(`${mediaUrl()}/${media.id}/content`)).status).toBe(404);
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);

    const uploaded = await editor.put(upload.url).set(browser).set(upload.headers).send(original);
    expect(uploaded.status).toBe(204);
    // The upload sits under the prefix that is never served.
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(true);
    expect((await editor.get(`${mediaUrl()}/${media.id}/content`)).status).toBe(404);
    expect((await editor.get(`${mediaUrl()}/${media.id}`)).body).toMatchObject({
      status: 'PENDING',
    });

    const completed = await complete(editor, media.id);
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
      created_by_user_id: a.platform.id,
    });
    // The original is gone; only the re-encoded file is kept.
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);
    const stored = t.storage.objects.get(mediaKey(a.venueId, media.id));
    expect(stored?.body.length).toBe(row.size_bytes);
    expect(stored?.body.includes('SecretCameraMaker')).toBe(false);

    const served = await editor.get(`${mediaUrl()}/${media.id}/content`).buffer(true);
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
      editor,
      a.venueId,
      await sampleImage(format),
      IMAGE_TYPE[format],
    );
    expect((await rowOf(image.id)).content_type).toBe('image/webp');
  });

  it('the platform can upload; the type that matters is the content, not the announcement', async () => {
    // Announced as PNG, really a JPEG: both are acceptable images.
    const image = await uploadImage(admin, a.venueId, await sampleImage('jpeg'), IMAGE_TYPE.png);
    expect(await rowOf(image.id)).toMatchObject({ status: 'READY', content_type: 'image/webp' });
  });

  it('completing twice is idempotent', async () => {
    const image = await uploadImage(editor, a.venueId);
    const again = await complete(editor, image.id);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id: image.id, status: 'READY' });
    expect(await auditOf(image.id)).toEqual(['media.uploaded']);
  });

  it('many completions at once: the upload is inspected once and the image stored once', async () => {
    const mediaId = await sent(editor, await sampleImage());
    const service = t.app.get(MediaService);
    let release!: () => void;
    t.storage.holdGets = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      // The first completion is held while it reads the upload...
      const first = complete(editor, mediaId).then((r) => r);
      for (let waited = 0; service.workload.running < 1; waited += 10) {
        if (waited > 5000) throw new Error('the completion never started');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // ...and every other one is refused at once instead of buffering the same upload again.
      const others = await Promise.all(
        Array.from({ length: 5 }, (_unused, index) =>
          complete(index % 2 === 0 ? admin : editor, mediaId),
        ),
      );
      for (const response of others) {
        expect(response.status).toBe(409);
        expect(response.body.error.details).toEqual({ reason: 'processing_in_progress' });
        expect(response.headers['retry-after']).toBe('2');
      }
      expect(service.workload).toEqual({ running: 1, waiting: 0 });
      release();
      t.storage.holdGets = undefined;
      const done = await first;
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({ id: mediaId, status: 'READY' });
    } finally {
      release();
      t.storage.holdGets = undefined;
    }
    expect(t.storage.puts.filter((key) => key === mediaKey(a.venueId, mediaId))).toHaveLength(1);
    expect(await auditOf(mediaId)).toEqual(['media.uploaded']);
    // Afterwards it simply answers the READY image.
    expect((await complete(admin, mediaId)).status).toBe(200);
    expect((await editor.get(`${mediaUrl()}/${mediaId}/content`)).status).toBe(200);
  });

  it('the bytes can be sent again before completing; the last upload counts', async () => {
    // Two different pictures with exactly the same file size (uncompressed PNG).
    const solid = (r: number, g: number, b: number) =>
      sharp({ create: { width: 40, height: 20, channels: 3, background: { r, g, b } } })
        .png({ compressionLevel: 0 })
        .toBuffer();
    const [red, blue] = [await solid(250, 0, 0), await solid(0, 0, 250)];
    expect(red.length).toBe(blue.length);
    expect(red.equals(blue)).toBe(false);

    const { media } = await announced(editor, red, IMAGE_TYPE.png);
    expect((await put(editor, media.id, red, IMAGE_TYPE.png)).status).toBe(204);
    expect((await put(editor, media.id, blue, IMAGE_TYPE.png)).status).toBe(204);
    expect((await complete(editor, media.id)).status).toBe(200);

    const served = await editor.get(`${mediaUrl()}/${media.id}/content`).buffer(true);
    const pixel = await sharp(served.body as Buffer)
      .raw()
      .toBuffer();
    // Blue, not red (WebP is lossy: compare loosely).
    expect(pixel[0]).toBeLessThan(40);
    expect(pixel[2]).toBeGreaterThan(200);
    // Once READY, nothing more can be sent.
    expect((await put(editor, media.id, red, IMAGE_TYPE.png)).status).toBe(404);
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);
  });
});

describe('announcing: validation', () => {
  it.each([
    ['SVG', { contentType: 'image/svg+xml', sizeBytes: 100, rightsConfirmed: true }, 'contentType'],
    ['GIF', { contentType: 'image/gif', sizeBytes: 100, rightsConfirmed: true }, 'contentType'],
    ['no type', { sizeBytes: 100, rightsConfirmed: true }, 'contentType'],
    ['zero bytes', { contentType: 'image/png', sizeBytes: 0, rightsConfirmed: true }, 'sizeBytes'],
    [
      'a fractional size',
      { contentType: 'image/png', sizeBytes: 10.5, rightsConfirmed: true },
      'sizeBytes',
    ],
    [
      'a size as text',
      { contentType: 'image/png', sizeBytes: '100', rightsConfirmed: true },
      'sizeBytes',
    ],
    [
      'over the limit',
      { contentType: 'image/png', sizeBytes: IMAGE_UPLOAD.maxBytes + 1, rightsConfirmed: true },
      'sizeBytes',
    ],
  ])('refuses %s', async (_name, body, path) => {
    const response = await announce(editor, body);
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
      const response = await announce(editor, {
        contentType: 'image/png',
        sizeBytes: 10,
        rightsConfirmed: true,
        ...extra,
      });
      expect(response.status).toBe(422);
    }
  });

  it('A-218: refuses an upload without the confirmed right to use the picture', async () => {
    const upload = { contentType: 'image/png', sizeBytes: 10 };
    for (const body of [
      upload,
      { ...upload, rightsConfirmed: false },
      { ...upload, rightsConfirmed: 'true' },
      { ...upload, rightsConfirmed: null },
    ]) {
      const response = await announce(editor, body);
      expect(response.status).toBe(422);
      expect(response.body.error.details.issues[0]).toMatchObject({
        path: 'rightsConfirmed',
        message: 'rights_not_confirmed',
      });
    }
  });

  it('A-218: the audit log says who confirmed the right, for which picture', async () => {
    const { media } = await announced(editor, await sampleImage());
    const audit = await t.db.owner.query<{ action: string; after: unknown; actor_user_id: string }>(
      `SELECT action, after, actor_user_id FROM audit_logs WHERE entity_id = $1`,
      [media.id],
    );
    expect(audit.rows).toEqual([
      {
        action: 'media.rights_confirmed',
        after: { rights_confirmed: true },
        actor_user_id: expect.any(String) as string,
      },
    ]);
  });

  it('accepts exactly the size limit', async () => {
    const response = await announce(editor, {
      contentType: 'image/png',
      sizeBytes: IMAGE_UPLOAD.maxBytes,
      rightsConfirmed: true,
    });
    expect(response.status).toBe(201);
  });
});

describe('sending the bytes through the API', () => {
  it('refuses a body that is not what was announced', async () => {
    const image = await sampleImage();
    const { media } = await announced(editor, image);
    const key = pendingUploadKey(a.venueId, media.id);

    const wrongType = await put(editor, media.id, image, IMAGE_TYPE.png);
    expect(wrongType.status).toBe(422);
    expect(wrongType.body.error.details).toEqual({ reason: 'upload_does_not_match_announcement' });

    const wrongSize = await put(editor, media.id, image.subarray(0, image.length - 1));
    expect(wrongSize.status).toBe(422);
    expect(wrongSize.body.error.details).toEqual({ reason: 'upload_does_not_match_announcement' });

    const larger = await put(editor, media.id, Buffer.concat([image, Buffer.from('x')]));
    expect(larger.status).toBe(422);

    const empty = await editor
      .put(`${mediaUrl()}/${media.id}/content`)
      .set(browser)
      .set('Content-Type', IMAGE_TYPE.jpeg)
      .set('Content-Length', '0');
    expect(empty.status).toBe(422);
    expect(empty.body.error.details).toEqual({ reason: 'empty_body' });

    expect(t.storage.objects.has(key)).toBe(false);
    // The announcement is still good.
    expect((await put(editor, media.id, image)).status).toBe(204);
  });

  it('refuses a body over the size limit without storing anything', async () => {
    const { media } = await announced(editor, await sampleImage());
    const login = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: a.platform.email, password: PASSWORD });
    // The declared length is refused up front, before a byte of the body is
    // read. Only the head is sent: a client still sending megabytes when the
    // server answers and closes gets a connection reset on Windows, which
    // discards the answer before it can be read.
    const { hostname, port } = new URL(t.baseUrl);
    const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      let received = Buffer.alloc(0);
      const socket = connect(Number(port), hostname, () => {
        socket.write(
          [
            `PUT ${mediaUrl()}/${media.id}/content HTTP/1.1`,
            `Host: ${hostname}:${port}`,
            `Origin: ${browser.Origin}`,
            `Cookie: ${SESSION_COOKIE_NAME}=${sessionCookieOf(login) ?? ''}`,
            `Content-Type: ${IMAGE_TYPE.jpeg}`,
            `Content-Length: ${String(IMAGE_UPLOAD.maxBytes + 1)}`,
            '',
            '',
          ].join('\r\n'),
        );
      });
      socket.on('data', (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        const end = received.indexOf('\r\n\r\n');
        if (end === -1) return;
        const head = received.subarray(0, end).toString('latin1');
        const length = Number(/^content-length:\s*(\d+)$/im.exec(head)?.[1] ?? 0);
        const body = received.subarray(end + 4);
        if (body.length < length) return;
        socket.destroy();
        resolve({
          status: Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]),
          body: body.subarray(0, length).toString('utf8'),
        });
      });
      socket.on('error', reject);
    });
    expect(answer.status).toBe(422);
    expect((JSON.parse(answer.body) as { error: { details: unknown } }).error.details).toEqual({
      reason: 'body_too_large',
    });
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);
  });

  it('refuses a body without a length (chunked)', async () => {
    const { media } = await announced(editor, await sampleImage());
    const login = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: a.platform.email, password: PASSWORD });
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

  it('an upload that is cut off stores nothing and does not disturb the server', async () => {
    const image = await sampleImage();
    const { media } = await announced(editor, image);
    const login = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: a.platform.email, password: PASSWORD });
    const { hostname, port } = new URL(t.baseUrl);
    await new Promise<void>((resolve, reject) => {
      const socket = connect(Number(port), hostname, () => {
        socket.write(
          [
            `PUT ${mediaUrl()}/${media.id}/content HTTP/1.1`,
            `Host: ${hostname}:${port}`,
            `Origin: ${browser.Origin}`,
            `Cookie: ${SESSION_COOKIE_NAME}=${sessionCookieOf(login) ?? ''}`,
            `Content-Type: ${IMAGE_TYPE.jpeg}`,
            `Content-Length: ${String(image.length)}`,
            '',
            '',
          ].join('\r\n'),
        );
        // Half of the announced bytes, then the connection dies.
        socket.write(image.subarray(0, Math.floor(image.length / 2)), () => {
          setTimeout(() => {
            socket.destroy();
            resolve();
          }, 150);
        });
      });
      socket.on('error', reject);
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);
    // The announcement is still good and the server still answers.
    expect((await put(editor, media.id, image)).status).toBe(204);
  });

  it('a JSON body is not an upload', async () => {
    const { media } = await announced(editor, await sampleImage());
    const response = await editor
      .put(`${mediaUrl()}/${media.id}/content`)
      .set(browser)
      .send({ some: 'json' });
    expect(response.status).toBe(422);
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);
  });

  it('stops accepting bytes when the upload window has passed', async () => {
    const image = await sampleImage();
    const { media } = await announced(editor, image);
    t.clock.advance((IMAGE_UPLOAD.uploadUrlTtlSeconds - 5) * 1000);
    expect((await put(editor, media.id, image)).status).toBe(204);
    t.clock.advance(10_000);
    const late = await put(editor, media.id, image);
    expect(late.status).toBe(409);
    expect(late.body.error.details).toEqual({ reason: 'upload_expired' });
  });

  it('answers 404 for an unknown, foreign or malformed image id', async () => {
    const image = await sampleImage();
    const { media } = await announced(editor, image);
    expect((await put(editor, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07', image)).status).toBe(404);
    expect((await put(editor, 'not-a-uuid', image)).status).toBe(404);
    // The editor of venue B, inside venue B, naming an upload of venue A.
    const foreign = await put(otherEditor, media.id, image, IMAGE_TYPE.jpeg, b.venueId);
    expect(foreign.status).toBe(404);
    expect(t.storage.objects.has(pendingUploadKey(b.venueId, media.id))).toBe(false);
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, media.id))).toBe(false);
  });

  it('needs a session, the web origin and the permission before any byte is read', async () => {
    const image = await sampleImage();
    const { media } = await announced(editor, image);
    const key = pendingUploadKey(a.venueId, media.id);

    const anonymous = await put(t.request(), media.id, image);
    expect(anonymous.status).toBe(401);
    const crossSite = await editor
      .put(`${mediaUrl()}/${media.id}/content`)
      .set('Origin', 'https://evil.example')
      .set('Content-Type', IMAGE_TYPE.jpeg)
      .send(image);
    expect(crossSite.status).toBe(403);
    expect(crossSite.body.error.code).toBe('ORIGIN_REJECTED');
    for (const agent of [waiter, secondWaiter]) {
      const response = await put(agent, media.id, image);
      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('FORBIDDEN');
    }
    // A member of another venue: venue A does not exist for them.
    const outsider = await signIn(t, b.owner.email);
    expect((await put(outsider, media.id, image)).status).toBe(404);
    expect(t.storage.objects.has(key)).toBe(false);
  });
});

describe('completing: what is refused', () => {
  it('nothing was uploaded yet: a conflict, and the announcement stays open', async () => {
    const image = await sampleImage();
    const { media } = await announced(editor, image);
    const early = await complete(editor, media.id);
    expect(early.status).toBe(409);
    expect(early.body.error.details).toEqual({ reason: 'upload_missing' });
    expect((await rowOf(media.id)).status).toBe('PENDING');
    expect((await put(editor, media.id, image)).status).toBe(204);
    expect((await complete(editor, media.id)).status).toBe(200);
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
    const mediaId = await sent(editor, bytes, IMAGE_TYPE.png);

    const response = await complete(editor, mediaId);
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('VALIDATION_FAILED');
    expect(response.body.error.details).toEqual({ reason: 'image_rejected', why });

    const row = await rowOf(mediaId);
    expect(row.status).toBe('REJECTED');
    expect(row.deleted_at).not.toBeNull();
    // Nothing of it is kept or served.
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, mediaId))).toBe(false);
    expect(t.storage.objects.has(mediaKey(a.venueId, mediaId))).toBe(false);
    expect((await editor.get(`${mediaUrl()}/${mediaId}`)).status).toBe(404);
    expect((await editor.get(`${mediaUrl()}/${mediaId}/content`)).status).toBe(404);
    expect((await complete(editor, mediaId)).status).toBe(404);
    expect((await put(editor, mediaId, bytes, IMAGE_TYPE.png)).status).toBe(404);
    expect(await auditOf(mediaId)).toEqual(['media.rejected']);
    const audit = await t.db.owner.query<{ after: unknown }>(
      `SELECT after FROM audit_logs WHERE entity_id = $1 AND action = 'media.rejected'`,
      [mediaId],
    );
    expect(audit.rows[0]?.after).toEqual({ reason: why });
  });

  it('the decoder message never reaches the client', async () => {
    const mediaId = await sent(
      editor,
      Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('MARKER-IN-FILE')]),
    );
    const response = await complete(editor, mediaId);
    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).not.toMatch(/MARKER|vips|jpeg|buffer/i);
  });

  it('a storage failure while storing the result leaves the upload open for a retry', async () => {
    const mediaId = await sent(editor, await sampleImage());
    t.storage.failNextPut = true;
    const failed = await complete(editor, mediaId);
    expect(failed.status).toBe(500);
    expect(failed.body.error.code).toBe('INTERNAL_ERROR');
    expect((await rowOf(mediaId)).status).toBe('PENDING');
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, mediaId))).toBe(true);
    expect((await complete(editor, mediaId)).status).toBe(200);
  });

  it('failing to delete the original afterwards does not fail the request', async () => {
    const mediaId = await sent(editor, await sampleImage());
    t.storage.failNextDelete = true;
    expect((await complete(editor, mediaId)).status).toBe(200);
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
    const { media, upload } = await announced(editor, image);
    expect(upload.via).toBe('storage');
    expect(upload.url).toContain(pendingUploadKey(a.venueId, media.id));
    expect(upload.headers).toEqual({
      'content-type': 'image/jpeg',
      'content-length': String(image.length),
    });

    const throughApi = await put(editor, media.id, image);
    expect(throughApi.status).toBe(409);
    expect(throughApi.body.error.details).toEqual({ reason: 'direct_upload_required' });

    // The browser PUTs to the storage; the API only ever reads it back.
    await t.storage.put(pendingUploadKey(a.venueId, media.id), image, {
      contentType: 'image/jpeg',
    });
    const completed = await complete(editor, media.id);
    expect(completed.status).toBe(200);
    expect(completed.body).toMatchObject({ status: 'READY', contentType: 'image/webp' });
  });

  it('whatever lands in storage is still inspected: an oversized or hostile object is rejected', async () => {
    const first = await announced(editor, await sampleImage());
    await t.storage.put(
      pendingUploadKey(a.venueId, first.media.id),
      Buffer.alloc(IMAGE_UPLOAD.maxBytes + 1, 0xff),
      { contentType: 'image/jpeg' },
    );
    const tooLarge = await complete(editor, first.media.id);
    expect(tooLarge.status).toBe(422);
    expect(tooLarge.body.error.details).toEqual({ reason: 'image_rejected', why: 'too_large' });
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, first.media.id))).toBe(false);

    const second = await announced(editor, await sampleImage());
    await t.storage.put(
      pendingUploadKey(a.venueId, second.media.id),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      // The storage reports whatever the uploader claimed.
      { contentType: 'image/jpeg' },
    );
    const hostile = await complete(editor, second.media.id);
    expect(hostile.body.error.details).toEqual({
      reason: 'image_rejected',
      why: 'unsupported_type',
    });
  });
});

describe('more than one API instance', () => {
  it("two instances completing different uploads of one asset: one wins, and the stored file is the winner's", async () => {
    // A second API process over the same database and the same storage.
    const second = await createApp({
      env: t.env,
      prisma: t.prisma,
      redis: null,
      clock: t.clock,
      emailProvider: t.emails,
      storageProvider: t.storage,
      rateLimiter: new MemoryRateLimiter(t.clock),
      logger: createLogger('silent'),
    });
    await second.listen(0, '127.0.0.1');
    const blocker = await t.db.owner.connect();
    try {
      const other = supertest.agent(await second.getUrl());
      const login = await other
        .post(`${API}/auth/login`)
        .set(browser)
        .send({ email: a.platform.email, password: PASSWORD });
      expect(login.status).toBe(200);

      // Different pictures of exactly the same file size (a JPEG may carry
      // trailing bytes; they are ignored and dropped by the pipeline).
      const [wideJpeg, tallJpeg] = [
        await sampleImage('jpeg', 60, 20),
        await sampleImage('jpeg', 20, 60),
      ];
      const size = Math.max(wideJpeg.length, tallJpeg.length) + 8;
      const padded = (image: Buffer) => Buffer.concat([image, Buffer.alloc(size - image.length)]);
      const [wide, tall] = [padded(wideJpeg), padded(tallJpeg)];
      expect(wide.length).toBe(tall.length);
      const key = pendingUploadKey(a.venueId, '');
      const { media } = await announced(editor, wide, IMAGE_TYPE.jpeg);
      const uploadKey = `${key}${media.id}`;
      const finalKey = mediaKey(a.venueId, media.id);
      await t.storage.put(uploadKey, wide, { contentType: IMAGE_TYPE.jpeg });

      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM venues WHERE id = $1 FOR UPDATE', [a.venueId]);
      // Instance 1 inspects the first upload and waits at the venue lock...
      const first = complete(editor, media.id).then((r) => r);
      await waitForBlockedStatement(t, 1);
      // ...the client uploads again (a pre-signed URL can be used more than once)...
      await t.storage.put(uploadKey, tall, { contentType: IMAGE_TYPE.jpeg });
      // ...and instance 2 inspects the second upload and waits too.
      const again = other
        .post(`${mediaUrl()}/${media.id}/complete`)
        .set(browser)
        .then((r) => r);
      await waitForBlockedStatement(t, 2);
      expect(t.storage.puts).not.toContain(finalKey);
      await blocker.query('COMMIT');

      const [one, two] = await Promise.all([first, again]);
      expect([one.status, two.status]).toEqual([200, 200]);
      expect(one.body).toEqual(two.body);

      // Written exactly once, and what is stored is what the row and the audit describe.
      expect(t.storage.puts.filter((written) => written === finalKey)).toHaveLength(1);
      const row = await rowOf(media.id);
      const stored = t.storage.objects.get(finalKey)?.body ?? Buffer.alloc(0);
      const metadata = await sharp(stored).metadata();
      expect([metadata.width, metadata.height]).toEqual([row.width, row.height]);
      expect(stored.length).toBe(row.size_bytes);
      expect([
        [60, 20],
        [20, 60],
      ]).toContainEqual([row.width, row.height]);
      const audit = await t.db.owner.query<{ after: { size_bytes: number; width: number } }>(
        `SELECT after FROM audit_logs WHERE entity_id = $1 AND action = 'media.uploaded'`,
        [media.id],
      );
      expect(audit.rows).toEqual([
        { after: { size_bytes: row.size_bytes, width: row.width, height: row.height } },
      ]);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
      await second.close();
    }
  });
});

describe('bounded work', () => {
  it('refuses new images at once when too many are already being inspected', async () => {
    const venue = await createVenue(t, 'Busy');
    const agent = await signIn(t, venue.platform.email);
    const image = await sampleImage('jpeg', 64, 64);
    const ids: string[] = [];
    // 2 at work + 8 in line is the most one process takes on; one more is too many.
    for (let n = 0; n < 11; n += 1) {
      const response = await agent
        .post(mediaUrl(venue.venueId))
        .set(browser)
        .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: image.length, rightsConfirmed: true });
      const id = (response.body as Announced).media.id;
      await t.storage.put(pendingUploadKey(venue.venueId, id), image, {
        contentType: IMAGE_TYPE.jpeg,
      });
      ids.push(id);
    }
    const finish = (id: string) =>
      agent.post(`${mediaUrl(venue.venueId)}/${id}/complete`).set(browser);

    let release!: () => void;
    t.storage.holdGets = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const inFlight = ids.slice(0, 10).map((id) => finish(id).then((r) => r));
      // Wait until all ten are in: two at work, eight in line.
      const service = t.app.get(MediaService);
      for (let waited = 0; service.workload.waiting < 8; waited += 10) {
        if (waited > 5000) throw new Error('the queue never filled up');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(service.workload).toEqual({ running: 2, waiting: 8 });
      const refused = await finish(ids[10] ?? '');
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('RATE_LIMITED');
      expect(refused.body.error.details).toEqual({ reason: 'image_queue_full' });
      expect(refused.headers['retry-after']).toBe('5');

      release();
      t.storage.holdGets = undefined;
      const done = await Promise.all(inFlight);
      expect(done.map((response) => response.status)).toEqual(Array<number>(10).fill(200));
    } finally {
      release();
      t.storage.holdGets = undefined;
    }
    // The refused one lost nothing: it is still open and completes now.
    expect((await finish(ids[10] ?? '')).status).toBe(200);
  });
});

describe('reading images', () => {
  it('every role of the venue can list, read and fetch; only READY images are listed', async () => {
    const image = await uploadImage(editor, a.venueId);
    const pending = await announced(editor, await sampleImage());
    for (const agent of [editor, admin, waiter, secondWaiter]) {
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
    const image = await uploadImage(editor, a.venueId);
    const list = await editor.get(mediaUrl());
    const one = await editor.get(`${mediaUrl()}/${image.id}`);
    for (const body of [list.body, one.body]) {
      expect(JSON.stringify(body)).not.toMatch(
        /storageKey|storage_key|venues\/[0-9a-f-]+\/media\/[0-9a-f-]+\.webp/,
      );
    }
  });

  it('pages newest first with a cursor, and each image appears exactly once', async () => {
    const venue = await createVenue(t, 'Paging');
    const agent = await signIn(t, venue.platform.email);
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
      expect((await editor.get(`${mediaUrl()}?${query}`)).status).toBe(422);
    }
  });

  it('an image of another venue does not exist here', async () => {
    const image = await uploadImage(editor, a.venueId);
    for (const path of ['', '/content']) {
      const response = await otherEditor.get(`${mediaUrl(b.venueId)}/${image.id}${path}`);
      expect(response.status).toBe(404);
    }
    const list = await otherEditor.get(`${mediaUrl(b.venueId)}?limit=100`);
    expect((list.body.items as { id: string }[]).map((item) => item.id)).not.toContain(image.id);
    expect((await complete(otherEditor, image.id, b.venueId)).status).toBe(404);
    expect((await remove(otherEditor, image.id, b.venueId)).status).toBe(404);
    expect((await rowOf(image.id)).deleted_at).toBeNull();
  });

  it('answers 404 when the row says READY and the storage has lost the file', async () => {
    const image = await uploadImage(editor, a.venueId);
    t.storage.objects.delete(mediaKey(a.venueId, image.id));
    const response = await editor.get(`${mediaUrl()}/${image.id}/content`);
    expect(response.status).toBe(404);
    expect(response.body.error.details).toEqual({ reason: 'image_missing' });
  });

  it('serves the type the server encoded, whatever the storage says', async () => {
    const image = await uploadImage(editor, a.venueId);
    const key = mediaKey(a.venueId, image.id);
    const stored = t.storage.objects.get(key);
    t.storage.objects.set(key, { body: stored?.body ?? Buffer.alloc(0), contentType: 'text/html' });
    const response = await editor.get(`${mediaUrl()}/${image.id}/content`);
    expect(response.headers['content-type']).toBe('image/webp');
  });
});

describe('who may write', () => {
  it("the owner and waiters cannot announce, complete or delete (A-213: images are the platform's)", async () => {
    const mediaId = await sent(editor, await sampleImage());
    for (const agent of [waiter, secondWaiter, await signIn(t, a.owner.email)]) {
      expect(
        (await announce(agent, { contentType: 'image/png', sizeBytes: 10, rightsConfirmed: true }))
          .status,
      ).toBe(403);
      expect((await complete(agent, mediaId)).status).toBe(403);
      expect((await remove(agent, mediaId)).status).toBe(403);
    }
    expect((await rowOf(mediaId)).status).toBe('PENDING');
  });

  it('a platform administrator removed while the image is being processed does not get it through', async () => {
    const venue = await createVenue(t, 'Demoted');
    const agent = await signIn(t, venue.platform.email);
    const image = await sampleImage();
    const response = await agent
      .post(mediaUrl(venue.venueId))
      .set(browser)
      .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: image.length, rightsConfirmed: true });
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
      await blocker.query(`UPDATE users SET is_platform_admin = false WHERE id = $1`, [
        venue.platform.id,
      ]);
      await blocker.query('COMMIT');
      const result = await pending;
      expect(result.status).toBe(403);
    } finally {
      blocker.release();
    }
    const row = await rowOf(mediaId);
    expect(row.status).toBe('PENDING');
    expect(await auditOf(mediaId)).toEqual([]);
    // Someone who still may can finish it.
    const still = await createUser(t, 'platform-still@example.test', 'Platforma', {
      platformAdmin: true,
    });
    const venueOwner = await signIn(t, still.email);
    expect(
      (await venueOwner.post(`${mediaUrl(venue.venueId)}/${mediaId}/complete`).set(browser)).status,
    ).toBe(200);
  });
});

describe('deleting', () => {
  it('deletes a READY image: row kept as deleted, file removed, no longer served', async () => {
    const image = await uploadImage(editor, a.venueId);
    const response = await remove(admin, image.id);
    expect(response.status).toBe(204);
    const row = await rowOf(image.id);
    expect(row.status).toBe('READY');
    expect(row.deleted_at).not.toBeNull();
    expect(t.storage.objects.has(mediaKey(a.venueId, image.id))).toBe(false);
    expect((await editor.get(`${mediaUrl()}/${image.id}`)).status).toBe(404);
    expect((await editor.get(`${mediaUrl()}/${image.id}/content`)).status).toBe(404);
    expect((await remove(editor, image.id)).status).toBe(404);
    expect(await auditOf(image.id)).toEqual(['media.uploaded', 'media.deleted']);
    const list = await editor.get(`${mediaUrl()}?limit=100`);
    expect((list.body.items as { id: string }[]).map((item) => item.id)).not.toContain(image.id);
  });

  it('cancels an announced upload, together with whatever was already sent', async () => {
    const image = await sampleImage();
    const mediaId = await sent(editor, image);
    expect((await remove(editor, mediaId)).status).toBe(204);
    expect(t.storage.objects.has(pendingUploadKey(a.venueId, mediaId))).toBe(false);
    expect((await put(editor, mediaId, image)).status).toBe(404);
    expect((await complete(editor, mediaId)).status).toBe(404);
  });

  it('refuses while a product shows the image, and allows it once the product is gone', async () => {
    // The fixture's product shows the fixture's image.
    const inUse = await remove(editor, a.mediaAssetId);
    expect(inUse.status).toBe(409);
    expect(inUse.body.error.details).toEqual({ reason: 'image_in_use' });
    expect((await rowOf(a.mediaAssetId)).deleted_at).toBeNull();
    expect(await auditOf(a.mediaAssetId)).toEqual([]);

    await t.db.owner.query(`UPDATE products SET deleted_at = now() WHERE image_id = $1`, [
      a.mediaAssetId,
    ]);
    expect((await remove(editor, a.mediaAssetId)).status).toBe(204);
  });

  it('an image deleted while it is being processed never becomes READY', async () => {
    const mediaId = await sent(editor, await sampleImage());
    const blocker = await t.db.owner.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM venues WHERE id = $1 FOR UPDATE', [a.venueId]);
      const pending = complete(editor, mediaId).then((r) => r);
      await waitForBlockedStatement(t);
      // The image is processed, and nothing of it has been stored yet: the
      // file is written only once the row is locked and found PENDING.
      expect(t.storage.objects.has(mediaKey(a.venueId, mediaId))).toBe(false);
      await blocker.query(`UPDATE media_assets SET deleted_at = now() WHERE id = $1`, [mediaId]);
      await blocker.query('COMMIT');
      expect((await pending).status).toBe(404);
    } finally {
      blocker.release();
    }
    expect((await rowOf(mediaId)).status).toBe('PENDING');
    // The processed file was never written.
    expect(t.storage.puts).not.toContain(mediaKey(a.venueId, mediaId));
    expect(await auditOf(mediaId)).toEqual([]);
  });

  it('a deletion through the API in the same moment leaves no file behind, whoever comes first', async () => {
    for (let round = 0; round < 6; round += 1) {
      const mediaId = await sent(editor, await sampleImage());
      const [completed, removed] = await Promise.all([
        complete(editor, mediaId),
        remove(admin, mediaId),
      ]);
      expect(removed.status).toBe(204);
      expect([200, 404]).toContain(completed.status);
      const row = await rowOf(mediaId);
      expect(row.deleted_at).not.toBeNull();
      expect(t.storage.objects.has(mediaKey(a.venueId, mediaId))).toBe(false);
      expect(t.storage.objects.has(pendingUploadKey(a.venueId, mediaId))).toBe(false);
      expect((await editor.get(`${mediaUrl()}/${mediaId}/content`)).status).toBe(404);
    }
  });

  it('a storage failure while deleting the file does not undo or fail the deletion', async () => {
    const image = await uploadImage(editor, a.venueId);
    t.storage.failNextDelete = true;
    expect((await remove(editor, image.id)).status).toBe(204);
    expect((await rowOf(image.id)).deleted_at).not.toBeNull();
    // Whatever is left in storage is unreachable: the row is gone for every reader.
    expect((await editor.get(`${mediaUrl()}/${image.id}`)).status).toBe(404);
    expect((await editor.get(`${mediaUrl()}/${image.id}/content`)).status).toBe(404);
  });
});

/** Fills a venue with images the way the database allows: announced, then processed. */
const FILL_WITH_PENDING = `
  INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes)
  SELECT id, $1::uuid, 'uploads/venues/' || $1 || '/' || id, 'image/png', 10
    FROM (SELECT gen_random_uuid() AS id FROM generate_series(1, $2::int)) AS ids`;
const MAKE_READY = `
  UPDATE media_assets
     SET status = 'READY', storage_key = 'venues/' || venue_id || '/media/' || id || '.webp',
         content_type = 'image/webp', width = 1, height = 1
   WHERE venue_id = $1 AND status = 'PENDING'`;

describe('limits', () => {
  it('announced uploads that nobody completed are closed after an hour and stop counting', async () => {
    const venue = await createVenue(t, 'Stale');
    let agent = await signIn(t, venue.platform.email);
    const image = await sampleImage();
    const post = () =>
      agent
        .post(mediaUrl(venue.venueId))
        .set(browser)
        .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: image.length, rightsConfirmed: true });

    const stale = (await post()).body as Announced;
    await agent
      .put(`${mediaUrl(venue.venueId)}/${stale.media.id}/content`)
      .set(browser)
      .set('Content-Type', IMAGE_TYPE.jpeg)
      .send(image);
    t.clock.advanceMinutes(59);
    // Hours later the platform administrator has signed in again (30 idle minutes, A-214).
    agent = await signIn(t, venue.platform.email);
    const recent = (await post()).body as Announced;
    expect((await rowOf(stale.media.id)).status).toBe('PENDING');

    t.clock.advanceMinutes(2);
    agent = await signIn(t, venue.platform.email);
    expect((await post()).status).toBe(201);
    const closed = await rowOf(stale.media.id);
    expect(closed.status).toBe('REJECTED');
    expect(closed.deleted_at).not.toBeNull();
    expect(t.storage.objects.has(pendingUploadKey(venue.venueId, stale.media.id))).toBe(false);
    // One that is not an hour old yet is left alone.
    expect((await rowOf(recent.media.id)).status).toBe('PENDING');
    // Housekeeping is recorded as the system's act, not the member's.
    const audit = await t.db.owner.query<{
      action: string;
      actor_type: string;
      actor_user_id: unknown;
    }>(
      `SELECT action, actor_type, actor_user_id FROM audit_logs WHERE entity_id = $1 AND action <> 'media.rights_confirmed'`,
      [stale.media.id],
    );
    expect(audit.rows).toEqual([
      { action: 'media.upload_expired', actor_type: 'SYSTEM', actor_user_id: null },
    ]);
  });

  it('an upload that was left for more than an hour can no longer be completed', async () => {
    const mediaId = await sent(editor, await sampleImage());
    t.clock.advanceMinutes(61);
    // Hours later the platform administrator has signed in again (30 idle minutes, A-214).
    editor = await signIn(t, a.platform.email);
    const late = await complete(editor, mediaId);
    expect(late.status).toBe(409);
    expect(late.body.error.details).toEqual({ reason: 'upload_expired' });
    expect((await rowOf(mediaId)).status).toBe('PENDING');
    expect(t.storage.puts).not.toContain(mediaKey(a.venueId, mediaId));
  });

  it('closing stale uploads never touches an image that became READY', async () => {
    const venue = await createVenue(t, 'StaleReady');
    let agent = await signIn(t, venue.platform.email);
    const image = await uploadImage(agent, venue.venueId);
    t.clock.advanceMinutes(120);
    // Hours later the platform administrator has signed in again (30 idle minutes, A-214).
    agent = await signIn(t, venue.platform.email);
    const response = await agent
      .post(mediaUrl(venue.venueId))
      .set(browser)
      .send({ contentType: IMAGE_TYPE.png, sizeBytes: 10, rightsConfirmed: true });
    expect(response.status).toBe(201);
    expect((await rowOf(image.id)).status).toBe('READY');
    expect((await agent.get(`${mediaUrl(venue.venueId)}/${image.id}/content`)).status).toBe(200);
  });

  it('a venue cannot hold more images than the limit; deleted ones do not count', async () => {
    const venue = await createVenue(t, 'Full');
    const agent = await signIn(t, venue.platform.email);
    // The fixture has one image already.
    await t.db.owner.query(FILL_WITH_PENDING, [venue.venueId, MENU_LIMITS.mediaAssetsPerVenue - 2]);
    await t.db.owner.query(MAKE_READY, [venue.venueId]);
    const post = () =>
      agent
        .post(mediaUrl(venue.venueId))
        .set(browser)
        .send({ contentType: 'image/png', sizeBytes: 10, rightsConfirmed: true });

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
    expect(
      (await announce(editor, { contentType: 'image/png', sizeBytes: 10, rightsConfirmed: true }))
        .status,
    ).toBe(201);
  });

  it('simultaneous announcements cannot exceed the limit', async () => {
    const venue = await createVenue(t, 'Race');
    const agent = await signIn(t, venue.platform.email);
    await t.db.owner.query(FILL_WITH_PENDING, [venue.venueId, MENU_LIMITS.mediaAssetsPerVenue - 3]);
    await t.db.owner.query(MAKE_READY, [venue.venueId]);
    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        agent
          .post(mediaUrl(venue.venueId))
          .set(browser)
          .send({ contentType: 'image/png', sizeBytes: 10, rightsConfirmed: true }),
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
    agent = await signIn(limited, venue.platform.email);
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
      .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: image.length, rightsConfirmed: true });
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
      .send({ contentType: IMAGE_TYPE.jpeg, sizeBytes: image.length, rightsConfirmed: true });
    expect(fourth.status).toBe(429);
    expect(fourth.body.error.code).toBe('RATE_LIMITED');
    expect(fourth.headers['retry-after']).toBeDefined();
    // Reading is not limited by it, and another user has their own budget.
    expect((await agent.get(`${base}/${mediaId}/content`)).status).toBe(200);
    const colleague = await createUser(limited, 'second-platform@example.test', 'Platforma', {
      platformAdmin: true,
    });
    const other = await signIn(limited, colleague.email);
    expect(
      (
        await other
          .post(base)
          .set(browser)
          .send({ contentType: 'image/png', sizeBytes: 10, rightsConfirmed: true })
      ).status,
    ).toBe(201);
  });
});
