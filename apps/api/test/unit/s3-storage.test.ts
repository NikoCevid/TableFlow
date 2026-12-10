import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S3StorageProvider } from '../../src/infra/storage/s3-storage-provider.ts';
import {
  InvalidStorageKeyError,
  ObjectTooLargeError,
  type UploadTarget,
  mediaKey,
  pendingUploadKey,
} from '../../src/infra/storage/storage-provider.ts';
import { type FakeS3, startFakeS3 } from '../support/fake-s3.ts';

const VENUE = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';
const ASSET = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b08';
const ACCESS_KEY = 'AKIAFAKEFAKEFAKEFAKE';
const SECRET_KEY = 'fake-secret-key-that-must-never-appear-anywhere';

let s3: FakeS3;
let storage: S3StorageProvider;

beforeAll(async () => {
  s3 = await startFakeS3();
  storage = new S3StorageProvider({
    bucket: s3.bucket,
    region: 'eu-central-1',
    endpoint: s3.endpoint,
    forcePathStyle: true,
    accessKeyId: ACCESS_KEY,
    secretAccessKey: SECRET_KEY,
  });
});

afterAll(async () => {
  await s3.close();
});

describe('S3StorageProvider against an S3-compatible endpoint', () => {
  it('puts an object into the bucket under the given key, with its type, signed', async () => {
    const key = mediaKey(VENUE, ASSET);
    await storage.put(key, Buffer.from('webp-bytes'), { contentType: 'image/webp' });
    expect(s3.objects.get(key)).toEqual({
      body: Buffer.from('webp-bytes'),
      contentType: 'image/webp',
    });
    const request = s3.requests.at(-1);
    expect(request?.method).toBe('PUT');
    expect(request?.path).toBe(`/${s3.bucket}/${key}`);
    expect(request?.headers.authorization).toContain(`Credential=${ACCESS_KEY}/`);
    expect(request?.headers.authorization).toContain('/eu-central-1/s3/aws4_request');
  });

  it('never sends the secret key', async () => {
    await storage.put(mediaKey(VENUE, ASSET), Buffer.from('x'), { contentType: 'image/webp' });
    await storage.get(mediaKey(VENUE, ASSET));
    expect(JSON.stringify(s3.requests.map((r) => [r.path, [...r.query], r.headers]))).not.toContain(
      SECRET_KEY,
    );
  });

  it('gets what was put, and undefined for a key that does not exist', async () => {
    const key = mediaKey(VENUE, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b09');
    expect(await storage.get(key)).toBeUndefined();
    const body = Buffer.from([0, 1, 2, 250, 251, 252]);
    await storage.put(key, body, { contentType: 'image/webp' });
    const stored = await storage.get(key);
    expect(stored?.contentType).toBe('image/webp');
    expect(stored?.body.equals(body)).toBe(true);
  });

  it('refuses to read an object larger than the caller allows', async () => {
    const key = pendingUploadKey(VENUE, ASSET);
    await storage.put(key, Buffer.alloc(2048, 7), { contentType: 'image/png' });
    await expect(storage.get(key, { maxBytes: 2047 })).rejects.toBeInstanceOf(ObjectTooLargeError);
    expect((await storage.get(key, { maxBytes: 2048 }))?.body.length).toBe(2048);
  });

  it('bounds the read itself when the store does not announce a length', async () => {
    const key = pendingUploadKey(VENUE, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b0d');
    await storage.put(key, Buffer.alloc(10_000, 7), { contentType: 'image/png' });
    s3.omitContentLength = true;
    try {
      await expect(storage.get(key, { maxBytes: 9_999 })).rejects.toBeInstanceOf(
        ObjectTooLargeError,
      );
      const whole = await storage.get(key, { maxBytes: 10_000 });
      expect(whole?.body.equals(Buffer.alloc(10_000, 7))).toBe(true);
      expect((await storage.get(key))?.body.length).toBe(10_000);
    } finally {
      s3.omitContentLength = false;
    }
  });

  it('a missing bucket is an error, not a missing object', async () => {
    const misconfigured = new S3StorageProvider({
      bucket: 'no-such-bucket',
      region: 'eu-central-1',
      endpoint: s3.endpoint,
      forcePathStyle: true,
      accessKeyId: ACCESS_KEY,
      secretAccessKey: SECRET_KEY,
    });
    await expect(misconfigured.get(mediaKey(VENUE, ASSET))).rejects.toThrow();
  });

  it('delete removes the object and is idempotent', async () => {
    const key = mediaKey(VENUE, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b0a');
    await storage.put(key, Buffer.from('x'), { contentType: 'image/webp' });
    await storage.delete(key);
    expect(s3.objects.has(key)).toBe(false);
    await expect(storage.delete(key)).resolves.toBeUndefined();
  });

  it('a failing store is an error, not "missing" (after one retry)', async () => {
    s3.failNext = 2;
    await expect(storage.get(mediaKey(VENUE, ASSET))).rejects.toThrow();
    expect(s3.failNext).toBe(0);
    // One transient failure is retried and succeeds.
    s3.failNext = 1;
    await expect(
      storage.put(mediaKey(VENUE, ASSET), Buffer.from('y'), { contentType: 'image/webp' }),
    ).resolves.toBeUndefined();
  });

  it.each(['../escape', '/absolute', 'venues/../x', '', 'Upper/Case'])(
    'refuses the key %j before making any request',
    async (key) => {
      const before = s3.requests.length;
      await expect(storage.get(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(
        storage.put(key, Buffer.from('x'), { contentType: 'image/png' }),
      ).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(storage.delete(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
      await expect(
        storage.createUploadUrl(key, {
          contentType: 'image/png',
          contentLength: 1,
          expiresInSeconds: 60,
        }),
      ).rejects.toBeInstanceOf(InvalidStorageKeyError);
      expect(s3.requests.length).toBe(before);
    },
  );
});

/** A URL is always handed out while direct uploads are on (the default). */
async function uploadUrl(
  ...args: Parameters<S3StorageProvider['createUploadUrl']>
): Promise<UploadTarget> {
  const target = await storage.createUploadUrl(...args);
  if (target === undefined) throw new Error('no upload URL');
  return target;
}

describe('presigned upload URLs', () => {
  const key = pendingUploadKey(VENUE, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b0b');
  const body = Buffer.from('pretend this is a PNG');

  it('is a short-lived PUT for exactly one key, with type and length signed', async () => {
    const before = Date.now();
    const target = await uploadUrl(key, {
      contentType: 'image/png',
      contentLength: body.length,
      expiresInSeconds: 300,
    });
    const url = new URL(target.url);
    expect(target.method).toBe('PUT');
    expect(target.headers).toEqual({ 'Content-Type': 'image/png' });
    expect(`${url.origin}${url.pathname}`).toBe(`${s3.endpoint}/${s3.bucket}/${key}`);
    expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('X-Amz-Credential')).toContain(`${ACCESS_KEY}/`);
    expect(url.searchParams.get('X-Amz-SignedHeaders')?.split(';').sort()).toEqual([
      'content-length',
      'content-type',
      'host',
    ]);
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    // No checksum of a body the signer never saw (the SDK default would add
    // the CRC32 of an empty body, and a real store would refuse the upload).
    expect([...url.searchParams.keys()].filter((name) => /checksum/i.test(name))).toEqual([]);
    expect(target.url).not.toContain(SECRET_KEY);
    expect(target.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 299_000);
    expect(target.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 300_000);
  });

  it('a browser-style PUT to the URL stores the object; the API never saw the bytes', async () => {
    const target = await uploadUrl(key, {
      contentType: 'image/png',
      contentLength: body.length,
      expiresInSeconds: 300,
    });
    const response = await fetch(target.url, {
      method: target.method,
      headers: target.headers,
      body,
    });
    expect(response.status).toBe(200);
    const stored = await storage.get(key);
    expect(stored?.body.equals(body)).toBe(true);
    expect(stored?.contentType).toBe('image/png');
  });

  it('an upload without the signed Content-Type is refused by the store', async () => {
    const target = await uploadUrl(key, {
      contentType: 'image/png',
      contentLength: body.length,
      expiresInSeconds: 300,
    });
    const response = await fetch(target.url, { method: 'PUT', body: new Blob([body]) });
    expect(response.status).toBe(403);
  });

  it('two URLs for two keys are different, and each names only its own key', async () => {
    const other = pendingUploadKey(VENUE, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b0c');
    const options = { contentType: 'image/png', contentLength: 5, expiresInSeconds: 60 };
    const [first, second] = await Promise.all([uploadUrl(key, options), uploadUrl(other, options)]);
    expect(first.url).not.toBe(second.url);
    expect(new URL(first.url).pathname).toContain(key);
    expect(new URL(first.url).pathname).not.toContain(other);
  });
});

describe('S3_DIRECT_UPLOADS=false (A-217)', () => {
  it('hands out no upload URL: uploads come through the API', async () => {
    const through = new S3StorageProvider({
      bucket: s3.bucket,
      region: 'eu-central-1',
      endpoint: s3.endpoint,
      forcePathStyle: true,
      accessKeyId: ACCESS_KEY,
      secretAccessKey: SECRET_KEY,
      directUploads: false,
    });
    expect(through.directUploads).toBe(false);
    expect(
      await through.createUploadUrl(pendingUploadKey(VENUE, ASSET), {
        contentType: 'image/png',
        contentLength: 5,
        expiresInSeconds: 60,
      }),
    ).toBeUndefined();
  });
});
