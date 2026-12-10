import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestDatabase, createTestDatabase } from '../testing/index.ts';
import {
  type BackupTools,
  type Tool,
  backupBaseKey,
  latestDump,
  objectsToCopy,
  ownEntries,
  restoreImages,
  runBackup,
} from './backup.ts';
import type { ObjectStore } from './object-store.ts';

/**
 * The backup's own logic, with small programs in place of pg_dump and age.
 * With the real ones, MinIO and a restore into an empty database:
 * infrastructure/rehearsal (A-217).
 */

function memoryStore(
  initial: Record<string, string> = {},
): ObjectStore & { readonly objects: Map<string, Buffer>; shorten: boolean } {
  const objects = new Map(Object.entries(initial).map(([key, value]) => [key, Buffer.from(value)]));
  return {
    objects,
    shorten: false,
    list: (prefix) => Promise.resolve([...objects.keys()].filter((key) => key.startsWith(prefix))),
    get: (key) => {
      const body = objects.get(key);
      return Promise.resolve(body === undefined ? undefined : Readable.from([body]));
    },
    putFile(key, file) {
      const body = readFileSync(file);
      objects.set(key, this.shorten ? body.subarray(1) : body);
      return Promise.resolve();
    },
    size: (key) => Promise.resolve(objects.get(key)?.length),
  };
}

const node = (script: string): Tool => [process.execPath, '-e', script, '--'];
/** "Encrypts" by writing `sealed:` before what it reads; -d takes it off again. */
const AGE = node(`
  const fs = require('node:fs'); const args = process.argv.slice(1);
  const at = args.indexOf('-o'); const chunks = [];
  process.stdin.on('data', (c) => chunks.push(c)).on('end', () => {
    const input = Buffer.concat(chunks).toString();
    const output = args.includes('--decrypt') ? input.replace('sealed:', '') : 'sealed:' + input;
    if (at < 0) process.stdout.write(output); else fs.writeFileSync(args[at + 1], output);
  });`);
const tools = (pgDump: string): BackupTools => ({
  pgDump: node(pgDump),
  pgRestore: node(''),
  age: AGE,
});

const NOW = new Date('2026-12-11T02:15:00.123Z');
const DUMP = 'db/2026/12/tableflow-20261211T021500Z.dump.age';
const RECIPIENT = 'age1test';
let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase('backup');
});
afterAll(async () => {
  await db.drop();
});

describe('names', () => {
  it('sort by time, and the newest dump is found among other files', () => {
    expect(`${backupBaseKey(NOW)}.dump.age`).toBe(DUMP);
    expect(
      latestDump([
        DUMP,
        'db/2026/09/tableflow-20260930T021500Z.dump.age',
        DUMP.replace('.dump', '.json'),
        'db/2027/01/something-else.dump.age',
      ]),
    ).toBe(DUMP);
    expect(latestDump([])).toBeUndefined();
  });

  it('copies only new images, never an upload nobody has inspected', () => {
    expect(
      objectsToCopy(
        ['venues/a/qr/1.png', 'venues/a/media/2.webp', 'uploads/venues/a/3'],
        ['objects/venues/a/qr/1.png.age'],
      ),
    ).toEqual(['venues/a/media/2.webp']);
  });
});

describe('ownEntries()', () => {
  it("leaves out what belongs to the provider: Supabase's default privileges", () => {
    const list = [
      ';',
      '; Archive created at 2026-12-10 19:01:32 UTC',
      '218; 1259 16400 TABLE public venues tableflow',
      '4001; 0 0 ACL public TABLE venues tableflow',
      '3999; 0 16400 TABLE DATA public venues tableflow',
      '2301; 826 16490 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES postgres',
      '2302; 826 16491 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES supabase_admin',
      '',
    ].join('\n');
    const own = ownEntries(list);
    expect(own.skipped).toBe(2);
    expect(own.list.trimEnd().split('\n')).toEqual([
      '218; 1259 16400 TABLE public venues tableflow',
      '4001; 0 0 ACL public TABLE venues tableflow',
      '3999; 0 16400 TABLE DATA public venues tableflow',
    ]);
  });
});

describe('runBackup()', () => {
  const run = (backups: ObjectStore, images: ObjectStore | undefined, pgDump: string) =>
    runBackup({
      sourceUrl: db.ownerUrl,
      recipient: RECIPIENT,
      backups,
      images,
      now: NOW,
      tools: tools(pgDump),
    });

  it('stores the dump, its counts and the new images, all encrypted', async () => {
    const backups = memoryStore({ 'objects/venues/a/qr/1.png.age': 'sealed:old' });
    const images = memoryStore({
      'venues/a/qr/1.png': 'qr',
      'venues/a/media/2.webp': 'picture',
      'uploads/venues/a/3': 'raw',
    });
    const report = await run(backups, images, `process.stdout.write('the dump')`);
    expect(report).toMatchObject({
      ok: true,
      dump: DUMP,
      images: { total: 3, copied: 1, failed: 0 },
    });
    expect(backups.objects.get(DUMP)?.toString()).toBe('sealed:the dump');
    const counts = backups.objects.get(DUMP.replace('.dump', '.json'))?.toString() ?? '';
    expect(JSON.parse(counts.replace('sealed:', ''))).toMatchObject({ counts: { venues: 0 } });
    expect([...backups.objects.keys()].sort()).toEqual([
      DUMP,
      DUMP.replace('.dump', '.json'),
      'objects/venues/a/media/2.webp.age',
      'objects/venues/a/qr/1.png.age',
    ]);
  });

  it('a dump that broke off is no backup, and its error quotes no data', async () => {
    const backups = memoryStore();
    await expect(
      run(
        backups,
        undefined,
        `process.stdout.write('half'); console.error('pg_dump: error: lost connection\\nDETAIL: ana@example.hr'); process.exitCode = 1`,
      ),
    ).rejects.toThrow(/lost connection(?!.*ana@)/s);
    expect(backups.objects.size).toBe(0);
  });

  it('an upload that was cut short is noticed', async () => {
    const backups = memoryStore();
    backups.shorten = true;
    await expect(run(backups, undefined, `process.stdout.write('x')`)).rejects.toThrow('expected');
  });

  it('one unreadable image does not stop the others, and the report is not ok', async () => {
    const images = memoryStore({ 'venues/a/media/1.webp': 'a', 'venues/a/media/2.webp': 'b' });
    const get = images.get.bind(images);
    images.get = (key) => (key.endsWith('1.webp') ? Promise.reject(new Error('503')) : get(key));
    const report = await run(memoryStore(), images, `process.stdout.write('x')`);
    expect(report.ok).toBe(false);
    expect(report.images).toEqual({ total: 2, copied: 1, failed: 1 });
  });
});

describe('restoreImages()', () => {
  it('puts back only what is missing, decrypted', async () => {
    const work = mkdtempSync(join(tmpdir(), 'tableflow-identity-'));
    try {
      const images = memoryStore({ 'venues/a/qr/1.png': 'newer' });
      const backups = memoryStore({
        'objects/venues/a/qr/1.png.age': 'sealed:older',
        'objects/venues/a/media/2.webp.age': 'sealed:picture',
      });
      expect(
        await restoreImages({
          backups,
          images,
          identityFile: work,
          tools: tools(''),
        }),
      ).toEqual({ total: 2, restored: 1 });
      expect(images.objects.get('venues/a/qr/1.png')?.toString()).toBe('newer');
      expect(images.objects.get('venues/a/media/2.webp')?.toString()).toBe('picture');
      expect(statSync(work).isDirectory()).toBe(true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
