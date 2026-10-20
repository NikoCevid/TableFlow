import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { type InspectionReport, inspectDatabase } from './inspect.ts';

/**
 * Logical restore drill (phase 12): proves that a backup of a TableFlow
 * database can be turned back into a working database, and how long it takes.
 *
 *   1. counts the source's rows (a snapshot "as of now");
 *   2. pg_dump of the source (custom format);
 *   3. a NEW, empty database on the target server; pg_restore into it;
 *   4. inspectDatabase() on the copy, compared with the snapshot;
 *   5. drops the copy (unless asked to keep it).
 *
 * The managed provider's point-in-time restore is drilled the same way: the
 * provider restores into a new instance, and `ops verify --compare` runs step
 * 4 against it (docs/runbooks/restore.md).
 *
 * Passwords never appear on a command line: pg_dump/pg_restore get the
 * connection from libpq environment variables of their own process.
 */

export interface RestoreDrillOptions {
  /** Owner-role URL of the database to back up. */
  readonly sourceUrl: string;
  /** Owner-role URL of the server to restore to (any database on it; a new one is created). */
  readonly targetUrl: string;
  /** Name of the database the copy goes into; must not exist. */
  readonly copyName: string;
  /** Keep the copy for inspection instead of dropping it. */
  readonly keep?: boolean;
  /** Directory with pg_dump and pg_restore (default: PATH). Must match the server's major version. */
  readonly binDir?: string;
}

export interface RestoreDrillReport {
  readonly ok: boolean;
  readonly copy: string;
  readonly kept: boolean;
  readonly dumpBytes: number;
  readonly durationsMs: {
    readonly dump: number;
    readonly restore: number;
    readonly verify: number;
  };
  readonly inspection: InspectionReport;
}

const COPY_NAME = /^[a-z][a-z0-9_]{0,62}$/;

/**
 * libpq environment of a connection URL (password included, never in argv).
 *
 * TLS is never weaker than the application's (A-163): libpq's `require` and
 * `verify-ca` do not check the host name (`require` not even the chain), so
 * any of them becomes `verify-full`, with the system CAs unless the URL names
 * a CA file (libpq 16: `sslrootcert=system`).
 */
export function libpqEnvironment(url: string): Record<string, string> {
  const parsed = new URL(url);
  const env: Record<string, string> = {
    PGHOST: parsed.hostname,
    PGPORT: parsed.port === '' ? '5432' : parsed.port,
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGDATABASE: decodeURIComponent(parsed.pathname.slice(1)),
  };
  const sslmode = parsed.searchParams.get('sslmode');
  if (sslmode === 'require' || sslmode === 'verify-ca' || sslmode === 'verify-full') {
    env.PGSSLMODE = 'verify-full';
    env.PGSSLROOTCERT = parsed.searchParams.get('sslrootcert') ?? 'system';
  } else if (sslmode !== null) {
    env.PGSSLMODE = sslmode;
  }
  return env;
}

/**
 * The part of a pg_dump/pg_restore error that may be shown: its error lines,
 * without CONTEXT/DETAIL/LINE/HINT lines (they can quote row data, e.g. the
 * COPY line with an e-mail or a hash), shortened.
 */
export function safeToolError(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /error|fatal/i.test(line) && !/^(CONTEXT|DETAIL|LINE \d+|HINT)\b/.test(line))
    .slice(0, 3)
    .map((line) => line.slice(0, 300));
  return lines.length === 0 ? 'no error text' : lines.join(' | ');
}

function onDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

function run(command: string, args: readonly string[], env: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      // Only what the tool needs: not this process's secrets.
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with ${String(code)}: ${safeToolError(stderr)}`));
    });
  });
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

export async function restoreDrill(options: RestoreDrillOptions): Promise<RestoreDrillReport> {
  if (!COPY_NAME.test(options.copyName)) {
    throw new Error('copy name must match /^[a-z][a-z0-9_]{0,62}$/');
  }
  const tool = (name: string) => (options.binDir === undefined ? name : join(options.binDir, name));
  const copyUrl = onDatabase(options.targetUrl, options.copyName);
  const work = mkdtempSync(join(tmpdir(), 'tableflow-drill-'));
  const dumpFile = join(work, 'source.dump');
  // Set from inside a callback: an object, so the finally block sees the change.
  const state = { created: false };
  try {
    const before = await withClient(
      options.sourceUrl,
      async (client) => (await inspectDatabase(client)).snapshot,
    );

    const dumpStarted = Date.now();
    await run(
      tool('pg_dump'),
      ['--format=custom', '--no-password', `--file=${dumpFile}`],
      libpqEnvironment(options.sourceUrl),
    );
    const dump = Date.now() - dumpStarted;

    await withClient(options.targetUrl, async (client) => {
      const exists = await client.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [
        options.copyName,
      ]);
      if (exists.rowCount !== 0) {
        throw new Error(`database ${options.copyName} already exists: choose a new copy name`);
      }
      await client.query(`CREATE DATABASE "${options.copyName}"`);
      state.created = true;
    });

    const restoreStarted = Date.now();
    await run(
      tool('pg_restore'),
      ['--no-owner', '--exit-on-error', '--no-password', `--dbname=${options.copyName}`, dumpFile],
      libpqEnvironment(copyUrl),
    );
    const restore = Date.now() - restoreStarted;

    const verifyStarted = Date.now();
    const inspection = await withClient(copyUrl, (client) =>
      inspectDatabase(client, { compareWith: before }),
    );
    const verify = Date.now() - verifyStarted;

    return {
      ok: inspection.ok,
      copy: options.copyName,
      kept: options.keep === true,
      dumpBytes: statSync(dumpFile).size,
      durationsMs: { dump, restore, verify },
      inspection,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (state.created && options.keep !== true) {
      // A failure here must not hide the drill's own result or error.
      await withClient(options.targetUrl, async (client) => {
        await client.query(`DROP DATABASE IF EXISTS "${options.copyName}" WITH (FORCE)`);
      }).catch(() => {
        process.stderr.write(
          `warning: the copy ${options.copyName} could not be dropped; drop it by hand\n`,
        );
      });
    }
  }
}
