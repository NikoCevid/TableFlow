import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryStorageProvider } from '../../src/infra/storage/in-memory-storage-provider.ts';
import { LocalStorageProvider } from '../../src/infra/storage/local-storage-provider.ts';
import {
  InvalidStorageKeyError,
  ObjectTooLargeError,
  type StorageProvider,
  assertValidStorageKey,
  mediaKey,
  pendingUploadKey,
  qrImageKey,
} from '../../src/infra/storage/storage-provider.ts';

const VENUE = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';
const CODE = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b08';

const HOSTILE_KEYS = [
  '',
  '/',
  '/etc/passwd',
  '../secret',
  'venues/../../etc/passwd',
  'venues/..',
  'venues//qr',
  'venues/./qr',
  'venues/a..b/x',
  'venues\\..\\x',
  'Venues/UPPER',
  'venues/qr code.png',
  'venues/qr\u0000.png',
  'venues/%2e%2e/x',
  '.hidden',
  'a/b/c/d/e/f/g/h/i',
  'x'.repeat(513),
  `venues/${'y'.repeat(129)}`,
];

describe('storage keys', () => {
  it('the QR image key is a valid key under the venue', () => {
    const key = qrImageKey(VENUE, CODE);
    expect(key).toBe(`venues/${VENUE}/qr/${CODE}.png`);
    expect(() => {
      assertValidStorageKey(key);
    }).not.toThrow();
  });

  it('media keys are valid, and an uninspected upload never shares a prefix with served objects', () => {
    const pending = pendingUploadKey(VENUE, CODE);
    const processed = mediaKey(VENUE, CODE);
    expect(pending).toBe(`uploads/venues/${VENUE}/${CODE}`);
    expect(processed).toBe(`venues/${VENUE}/media/${CODE}.webp`);
    for (const key of [pending, processed]) {
      expect(() => {
        assertValidStorageKey(key);
      }).not.toThrow();
    }
    expect(pending.startsWith('venues/')).toBe(false);
  });

  it.each(HOSTILE_KEYS)('refuses the key %j', (key) => {
    expect(() => {
      assertValidStorageKey(key);
    }).toThrow(InvalidStorageKeyError);
  });

  it('the error never echoes the key', () => {
    try {
      assertValidStorageKey('../../etc/shadow');
      expect.unreachable('must throw');
    } catch (error) {
      expect((error as Error).message).not.toContain('shadow');
    }
  });
});

describe.each([
  ['InMemoryStorageProvider', () => Promise.resolve(new InMemoryStorageProvider())],
  [
    'LocalStorageProvider',
    async () => new LocalStorageProvider(await mkdtemp(join(tmpdir(), 'tableflow-storage-'))),
  ],
] as const)('%s (port contract)', (_name, create) => {
  let storage: StorageProvider;
  const key = qrImageKey(VENUE, CODE);

  beforeAll(async () => {
    storage = await create();
  });

  it('returns undefined for a missing object', async () => {
    expect(await storage.get(key)).toBeUndefined();
  });

  it('stores and returns the bytes and the content type', async () => {
    const body = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 10, 13]);
    await storage.put(key, body, { contentType: 'image/png' });
    const stored = await storage.get(key);
    expect(stored?.contentType).toBe('image/png');
    expect(stored?.body.equals(body)).toBe(true);
  });

  it('put replaces an existing object', async () => {
    await storage.put(key, Buffer.from('second'), { contentType: 'text/plain' });
    const stored = await storage.get(key);
    expect(stored?.body.toString()).toBe('second');
    expect(stored?.contentType).toBe('text/plain');
  });

  it('does not hand out its internal buffer', async () => {
    const body = Buffer.from('original');
    const other = qrImageKey(VENUE, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b09');
    await storage.put(other, body, { contentType: 'text/plain' });
    body.write('tampered');
    expect((await storage.get(other))?.body.toString()).toBe('original');
  });

  it('refuses to read an object larger than the caller allows, and reads one at the limit', async () => {
    const sized = qrImageKey(VENUE, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b0b');
    await storage.put(sized, Buffer.alloc(100, 7), { contentType: 'image/png' });
    await expect(storage.get(sized, { maxBytes: 99 })).rejects.toBeInstanceOf(ObjectTooLargeError);
    expect((await storage.get(sized, { maxBytes: 100 }))?.body.length).toBe(100);
    expect(await storage.get(`${sized}x`, { maxBytes: 1 })).toBeUndefined();
  });

  it('offers no direct upload URL: the bytes go through the API', async () => {
    expect(
      await storage.createUploadUrl(pendingUploadKey(VENUE, CODE), {
        contentType: 'image/png',
        contentLength: 10,
        expiresInSeconds: 60,
      }),
    ).toBeUndefined();
  });

  it('delete removes the object and is idempotent', async () => {
    await storage.delete(key);
    expect(await storage.get(key)).toBeUndefined();
    await expect(storage.delete(key)).resolves.toBeUndefined();
  });

  it.each(HOSTILE_KEYS)('refuses the key %j in every operation', async (hostile) => {
    await expect(storage.get(hostile)).rejects.toBeInstanceOf(InvalidStorageKeyError);
    await expect(
      storage.put(hostile, Buffer.from('x'), { contentType: 'text/plain' }),
    ).rejects.toBeInstanceOf(InvalidStorageKeyError);
    await expect(storage.delete(hostile)).rejects.toBeInstanceOf(InvalidStorageKeyError);
    await expect(
      storage.createUploadUrl(hostile, {
        contentType: 'image/png',
        contentLength: 1,
        expiresInSeconds: 60,
      }),
    ).rejects.toBeInstanceOf(InvalidStorageKeyError);
  });
});

describe('LocalStorageProvider on disk', () => {
  let root: string;
  let outside: string;
  let storage: LocalStorageProvider;

  beforeAll(async () => {
    const base = await mkdtemp(join(tmpdir(), 'tableflow-storage-disk-'));
    root = join(base, 'root');
    outside = join(base, 'outside.txt');
    await writeFile(outside, 'must stay untouched');
    storage = new LocalStorageProvider(root);
  });

  afterAll(async () => {
    await rm(join(root, '..'), { recursive: true, force: true });
  });

  it('creates private files and directories, and leaves no temporary file behind', async () => {
    const key = qrImageKey(VENUE, CODE);
    await storage.put(key, Buffer.from('png'), { contentType: 'image/png' });
    const directory = join(root, 'venues', VENUE, 'qr');
    expect((await readdir(directory)).sort()).toEqual([`${CODE}.png`, `${CODE}.png.meta.json`]);
    // Windows has no POSIX permission bits (Node reports 0o666 / 0o777 there);
    // the servers this runs on are Linux, where the modes are what protects.
    if (process.platform !== 'win32') {
      expect((await stat(join(directory, `${CODE}.png`))).mode & 0o777).toBe(0o600);
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
    }
  });

  it('the metadata sidecar of one object cannot be read or overwritten as another object', async () => {
    const sidecar = `${qrImageKey(VENUE, CODE)}.meta.json`;
    await expect(storage.get(sidecar)).rejects.toBeInstanceOf(InvalidStorageKeyError);
    await expect(
      storage.put(sidecar, Buffer.from('{"contentType":"text/html"}'), {
        contentType: 'application/json',
      }),
    ).rejects.toBeInstanceOf(InvalidStorageKeyError);
    expect((await storage.get(qrImageKey(VENUE, CODE)))?.contentType).toBe('image/png');
  });

  it('never touches anything outside its root', async () => {
    for (const key of ['../outside.txt', 'venues/../../outside.txt']) {
      await expect(storage.delete(key)).rejects.toBeInstanceOf(InvalidStorageKeyError);
    }
    expect((await stat(outside)).size).toBe('must stay untouched'.length);
  });

  it('an object without readable metadata does not exist', async () => {
    const key = qrImageKey(VENUE, '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b0a');
    await storage.put(key, Buffer.from('x'), { contentType: 'image/png' });
    await writeFile(join(root, `${key}.meta.json`), '{"contentType":42}');
    expect(await storage.get(key)).toBeUndefined();
  });
});
