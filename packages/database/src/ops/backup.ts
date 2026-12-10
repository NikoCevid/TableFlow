import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import type { ObjectStore } from './object-store.ts';
import { type DatabaseSnapshot, type InspectionReport, inspectDatabase } from './inspect.ts';
import { libpqEnvironment, safeToolError } from './restore-drill.ts';

/**
 * Our own nightly backup (A-217), beside the provider's: in another company's
 * storage, so that losing the database provider (or the account there) does
 * not lose the data.
 *
 *   db/<yyyy>/<mm>/tableflow-<time>.dump.age   pg_dump (custom format) of
 *                                              schema `public`
 *   db/<yyyy>/<mm>/tableflow-<time>.json.age   its row counts, to check a restore
 *   objects/<key>.age                          every image (menu pictures, QR
 *                                              codes), copied once: an object
 *                                              never changes under its key
 *
 * Everything is encrypted with `age` to a PUBLIC key. The server cannot read
 * its own backups; the private key is kept offline by the operator. The dump
 * is piped into age: it never touches the disk in clear.
 *
 * Nothing here deletes: old dumps expire by the bucket's lifecycle rule, and
 * the server's storage key should not be able to delete at all, so that
 * whoever breaks into the server cannot destroy the backups.
 */

/** Command and its first arguments; tests put their own programs here. */
export type Tool = readonly [string, ...string[]];
export interface BackupTools {
  readonly pgDump: Tool;
  readonly pgRestore: Tool;
  readonly age: Tool;
}
export const DEFAULT_TOOLS: BackupTools = {
  pgDump: ['pg_dump'],
  pgRestore: ['pg_restore'],
  age: ['age'],
};

const DUMP_KEY = /^db\/\d{4}\/\d{2}\/tableflow-\d{8}T\d{6}Z\.dump\.age$/;
const DUMP_SUFFIX = '.dump.age';
const COUNTS_SUFFIX = '.json.age';
export const OBJECT_PREFIX = 'objects/';
/** Uploads nobody has inspected yet: never served, gone within the hour. */
const PENDING_UPLOADS = 'uploads/';

/** `db/2026/12/tableflow-20261211T020000Z` */
export function backupBaseKey(at: Date): string {
  const stamp = at
    .toISOString()
    .replace(/\.\d{3}/, '')
    .replace(/[-:]/g, '');
  return `db/${stamp.slice(0, 4)}/${stamp.slice(4, 6)}/tableflow-${stamp}`;
}

/** The newest dump among the keys of a bucket (names sort by time). */
export function latestDump(keys: readonly string[]): string | undefined {
  return keys
    .filter((key) => DUMP_KEY.test(key))
    .sort()
    .at(-1);
}

/** Images that are in the live bucket and not yet in the backup. */
export function objectsToCopy(
  live: readonly string[],
  backedUp: readonly string[],
): readonly string[] {
  const done = new Set(backedUp);
  return live.filter(
    (key) => !key.startsWith(PENDING_UPLOADS) && !done.has(`${OBJECT_PREFIX}${key}.age`),
  );
}

/** The role that owns everything of ours in the database. */
const OWNER = 'tableflow';

/**
 * Of a `pg_restore --list`, only what belongs to us. The schema `public` of a
 * provider's database holds entries of the provider too (on Supabase its
 * DEFAULT PRIVILEGES, owned by `postgres` and `supabase_admin`): our owner role
 * may not create them, and a restore that tried would fail as a whole. A new
 * project has its own. Every entry line ends with its owner.
 */
export function ownEntries(list: string): { readonly list: string; readonly skipped: number } {
  const entries = list.split('\n').filter((line) => /^\d+; /.test(line));
  const own = entries.filter((line) => line.trimEnd().endsWith(` ${OWNER}`));
  return { list: `${own.join('\n')}\n`, skipped: entries.length - own.length };
}

interface Stage {
  readonly tool: Tool;
  readonly args: readonly string[];
  readonly env?: Record<string, string>;
}

/**
 * Runs programs as a pipe, each one's output into the next one's input, and
 * succeeds only if EVERY one exits with 0 (a dump that broke off in the
 * middle must not pass because age encrypted what it got).
 */
async function runPipe(
  stages: readonly Stage[],
  options: { readonly input?: Readable; readonly output?: Writable } = {},
): Promise<void> {
  const running = stages.map(({ tool: [command, ...first], args, env }) => {
    const child = spawn(command, [...first, ...args], {
      // Only what the tool needs: none of this process's secrets.
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 20_000) stderr += chunk.toString();
    });
    const exit = new Promise<void>((resolve, reject) => {
      child.on('error', () => {
        reject(new Error(`${command} could not be started`));
      });
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${command} exited with ${String(code)}: ${safeToolError(stderr)}`));
      });
    });
    return { child, exit };
  });

  const links: Promise<unknown>[] = [];
  // A program that ended early breaks the pipe of the one before it. Its exit
  // code says why; the broken pipe itself is not the story.
  const link = (from: Readable, to: Writable) => {
    links.push(pipeline(from, to).catch(() => undefined));
  };
  const first = running[0];
  const last = running.at(-1);
  if (first === undefined || last === undefined) return;
  if (options.input === undefined) first.child.stdin.end();
  else link(options.input, first.child.stdin);
  for (const [index, { child }] of running.entries()) {
    const next = running[index + 1];
    if (next !== undefined) link(child.stdout, next.child.stdin);
  }
  if (options.output === undefined) last.child.stdout.resume();
  else link(last.child.stdout, options.output);

  const results = await Promise.allSettled(running.map(({ exit }) => exit));
  await Promise.all(links);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed !== undefined) throw failed.reason as Error;
}

async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export interface BackupOptions {
  /** Owner-role URL (a direct or session connection, never a transaction pooler). */
  readonly sourceUrl: string;
  /** age public key (`age1...`). */
  readonly recipient: string;
  readonly backups: ObjectStore;
  /** The live image bucket; undefined: only the database is backed up. */
  readonly images?: ObjectStore | undefined;
  readonly now?: Date;
  readonly tools?: BackupTools;
}

export interface BackupReport {
  readonly ok: boolean;
  readonly dump: string;
  readonly dumpBytes: number;
  readonly sha256: string;
  readonly images: {
    readonly total: number;
    readonly copied: number;
    readonly failed: number;
  } | null;
  readonly durationMs: number;
}

export async function runBackup(options: BackupOptions): Promise<BackupReport> {
  const started = Date.now();
  const tools = options.tools ?? DEFAULT_TOOLS;
  const base = backupBaseKey(options.now ?? new Date());
  const work = mkdtempSync(join(tmpdir(), 'tableflow-backup-'));
  const encrypt = (input: readonly Stage[], target: string, source?: Readable) =>
    runPipe(
      [...input, { tool: tools.age, args: ['--encrypt', '-r', options.recipient, '-o', target] }],
      source === undefined ? {} : { input: source },
    );
  const upload = async (key: string, file: string): Promise<string> => {
    const { size } = statSync(file);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    await options.backups.putFile(key, file);
    // Ask for it back: an upload that was cut short is not a backup.
    const stored = await options.backups.size(key);
    if (stored !== size) {
      throw new Error(
        `${key}: the storage has ${String(stored ?? 0)} bytes, expected ${String(size)}`,
      );
    }
    return hash.digest('hex');
  };
  try {
    // Counted BEFORE the dump: everything created until then must be in it.
    const snapshot = await withClient(
      options.sourceUrl,
      async (client) => (await inspectDatabase(client)).snapshot,
    );
    const dumpFile = join(work, 'dump.age');
    await encrypt(
      [
        {
          tool: tools.pgDump,
          // Only our schema: on Supabase the others belong to the provider.
          args: ['--format=custom', '--no-password', '--schema=public'],
          env: libpqEnvironment(options.sourceUrl),
        },
      ],
      dumpFile,
    );
    const countsFile = join(work, 'counts.json');
    writeFileSync(countsFile, JSON.stringify(snapshot), { mode: 0o600 });
    await encrypt([], `${countsFile}.age`, createReadStream(countsFile));

    await upload(`${base}${COUNTS_SUFFIX}`, `${countsFile}.age`);
    // The dump last: a dump that is there always has its counts.
    const sha256 = await upload(`${base}${DUMP_SUFFIX}`, dumpFile);

    const images = await copyImages(options, encrypt, upload, work);
    return {
      ok: images === null || images.failed === 0,
      dump: `${base}${DUMP_SUFFIX}`,
      dumpBytes: statSync(dumpFile).size,
      sha256,
      images,
      durationMs: Date.now() - started,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function copyImages(
  options: BackupOptions,
  encrypt: (input: readonly Stage[], target: string, source?: Readable) => Promise<void>,
  upload: (key: string, file: string) => Promise<string>,
  work: string,
): Promise<BackupReport['images']> {
  const { images, backups } = options;
  if (images === undefined) return null;
  const live = await images.list('');
  const missing = objectsToCopy(live, await backups.list(OBJECT_PREFIX));
  let copied = 0;
  let failed = 0;
  for (const key of missing) {
    const file = join(work, 'object.age');
    try {
      const body = await images.get(key);
      // Deleted since the list was made: nothing to keep.
      if (body === undefined) continue;
      await encrypt([], file, body);
      await upload(`${OBJECT_PREFIX}${key}.age`, file);
      copied += 1;
    } catch {
      // One unreadable picture must not stop the others; the report says so.
      failed += 1;
    } finally {
      rmSync(file, { force: true });
    }
  }
  return { total: live.length, copied, failed };
}

export interface RestoreOptions {
  readonly backups: ObjectStore;
  /** Key of the dump, or `latest`. */
  readonly from: string;
  /** File with the age private key. */
  readonly identityFile: string;
  /** Owner-role URL of an EMPTY database whose three roles exist. */
  readonly targetUrl: string;
  readonly tools?: BackupTools;
}

export interface RestoreReport {
  readonly ok: boolean;
  readonly dump: string;
  /** Entries of the provider that were left out (`ownEntries`). */
  readonly skippedEntries: number;
  readonly durationsMs: { readonly restore: number; readonly verify: number };
  readonly inspection: InspectionReport;
}

export async function restoreBackup(options: RestoreOptions): Promise<RestoreReport> {
  const tools = options.tools ?? DEFAULT_TOOLS;
  const dump =
    options.from === 'latest' ? latestDump(await options.backups.list('db/')) : options.from;
  if (dump === undefined) throw new Error('there is no backup in the bucket');
  if (!DUMP_KEY.test(dump)) throw new Error('--from must be `latest` or the key of a .dump.age');

  await withClient(options.targetUrl, async (client) => {
    const tables = await client.query(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm') LIMIT 1`,
    );
    // Never over an existing database: a restore goes into a new, empty one.
    if (tables.rowCount !== 0) {
      throw new Error('the target database is not empty: restore into a new project or database');
    }
  });

  const decrypt: Stage = {
    tool: tools.age,
    args: ['--decrypt', '-i', options.identityFile],
  };
  const countsKey = `${dump.slice(0, -DUMP_SUFFIX.length)}${COUNTS_SUFFIX}`;
  const counts = await options.backups.get(countsKey);
  if (counts === undefined) throw new Error(`${countsKey} is missing`);
  const before = JSON.parse(await collect([decrypt], counts)) as DatabaseSnapshot;

  const body = await options.backups.get(dump);
  if (body === undefined) throw new Error(`${dump} does not exist`);
  const restoreStarted = Date.now();
  // The dump is read twice (its list, then its content), so it lies decrypted
  // in a directory of this process alone, for as long as the restore takes.
  const work = mkdtempSync(join(tmpdir(), 'tableflow-restore-'));
  let skippedEntries: number;
  try {
    const file = join(work, 'dump');
    await runPipe([{ ...decrypt, args: [...decrypt.args, '-o', file] }], { input: body });
    const own = ownEntries(await collect([{ tool: tools.pgRestore, args: ['--list', file] }]));
    skippedEntries = own.skipped;
    const listFile = join(work, 'list');
    writeFileSync(listFile, own.list, { mode: 0o600 });
    await runPipe([
      {
        tool: tools.pgRestore,
        // --schema: the objects IN `public`, not the schema itself, which
        // exists already and is not ours on Supabase.
        args: [
          '--no-owner',
          '--exit-on-error',
          '--no-password',
          '--single-transaction',
          '--schema=public',
          `--use-list=${listFile}`,
          `--dbname=${libpqEnvironment(options.targetUrl).PGDATABASE ?? ''}`,
          file,
        ],
        env: libpqEnvironment(options.targetUrl),
      },
    ]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const restore = Date.now() - restoreStarted;

  const verifyStarted = Date.now();
  const inspection = await withClient(options.targetUrl, (client) =>
    inspectDatabase(client, { compareWith: before }),
  );
  return {
    ok: inspection.ok,
    dump,
    skippedEntries,
    durationsMs: { restore, verify: Date.now() - verifyStarted },
    inspection,
  };
}

/** Runs a pipe (over `input`, if any) and returns its output as text. */
async function collect(stages: readonly Stage[], input?: Readable): Promise<string> {
  const { PassThrough } = await import('node:stream');
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on('data', (chunk: Buffer) => chunks.push(chunk));
  await runPipe(stages, input === undefined ? { output } : { input, output });
  return Buffer.concat(chunks).toString('utf8');
}

/** Puts the images back that the live bucket does not have. Never overwrites. */
export async function restoreImages(options: {
  readonly backups: ObjectStore;
  readonly images: ObjectStore;
  readonly identityFile: string;
  readonly tools?: BackupTools;
}): Promise<{ readonly total: number; readonly restored: number }> {
  const tools = options.tools ?? DEFAULT_TOOLS;
  const live = new Set(await options.images.list(''));
  const keys = await options.backups.list(OBJECT_PREFIX);
  const work = mkdtempSync(join(tmpdir(), 'tableflow-images-'));
  let restored = 0;
  try {
    for (const key of keys) {
      const original = key.slice(OBJECT_PREFIX.length, -'.age'.length);
      if (live.has(original)) continue;
      const body = await options.backups.get(key);
      if (body === undefined) continue;
      const file = join(work, 'object');
      await runPipe(
        [{ tool: tools.age, args: ['--decrypt', '-i', options.identityFile, '-o', file] }],
        { input: body },
      );
      await options.images.putFile(original, file, contentTypeOf(original));
      rmSync(file, { force: true });
      restored += 1;
    }
    return { total: keys.length, restored };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** The two kinds of file the API stores (storage-provider.ts). */
function contentTypeOf(key: string): string {
  return key.endsWith('.png') ? 'image/png' : 'image/webp';
}
