import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  type AppEnv,
  EnvValidationError,
  isProductionLike,
  loadBackupEnv,
  loadToolingEnv,
  transportProblem,
} from '@tableflow/config';
import pg from 'pg';
import {
  type DatabaseSnapshot,
  type InspectionReport,
  inspectDatabase,
} from '../src/ops/inspect.ts';
import { type MfaKeyring, mfaKeyring } from '../src/crypto/mfa-envelope.ts';
import { restoreBackup, restoreImages, runBackup } from '../src/ops/backup.ts';
import { bootstrapPlatformAdmin } from '../src/ops/bootstrap.ts';
import { reencryptMfaSecrets } from '../src/ops/mfa-reencrypt.ts';
import { s3ObjectStore } from '../src/ops/object-store.ts';
import { prismaEngineUrl } from '../src/ops/prisma-url.ts';
import { credentialsOf, provisionRoles } from '../src/ops/provision.ts';
import { UserPrivacyError, exportUser, pseudonymiseUser } from '../src/ops/user-privacy.ts';
import { restoreDrill } from '../src/ops/restore-drill.ts';
import { convertRetiredRoles, describeRetiredRoles } from '../src/ops/retired-roles.ts';

/**
 * Operations tool of a deployment (the `ops` image; phase 12). Always runs as
 * the OWNER role (DATABASE_MIGRATION_URL), never as a runtime role.
 *
 *   ops provision-roles               creates the three roles in a provider's
 *                                     database (Supabase), or sets their
 *                                     passwords again. Needs DATABASE_ADMIN_URL,
 *                                     DATABASE_URL and WORKER_DATABASE_URL
 *   ops migrate                       prisma migrate deploy, then verify
 *   ops verify [--snapshot FILE] [--compare FILE]
 *                                     checks migrations, roles, RLS, integrity;
 *                                     writes / compares a row-count snapshot
 *   ops restore-drill --copy NAME [--keep]
 *                                     dump + restore into NAME on the server of
 *                                     RESTORE_TARGET_URL, verify, drop
 *   ops backup                        encrypted dump and images to the backup
 *                                     bucket (BACKUP_*), then the heartbeat
 *   ops restore --from latest|KEY --identity-file FILE
 *                                     a backup into the EMPTY database of
 *                                     DATABASE_MIGRATION_URL, then verify
 *   ops restore-images --identity-file FILE
 *                                     images the live bucket (S3_*) lacks
 *   ops reencrypt-mfa                 rewrites stored second factors with
 *                                     MFA_ENCRYPTION_KEY (key rotation; the old
 *                                     keys in MFA_PREVIOUS_ENCRYPTION_KEYS)
 *   ops pseudonymize-user --user-id ID --confirm
 *                                     GDPR: replaces a staff member's identity
 *                                     with a pseudonym, removes credentials,
 *                                     second factor, sessions, memberships
 *   ops export-user --user-id ID --out FILE
 *                                     GDPR: everything held about a staff
 *                                     member, as JSON (personal data!)
 *   ops bootstrap-platform-admin --email E --name N [--additional]
 *                                (--link-file PATH | --print-link)
 *                                     first platform administrator: a one-time
 *                                     link to set the password
 *
 * Output is JSON on stdout (reports) or one line of text; nothing it prints
 * contains a password or a connection string. Exit code 1 on any finding.
 */

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const rootEnv = fileURLToPath(new URL('../../../.env', import.meta.url));

const COMMANDS = [
  'provision-roles',
  'migrate',
  'verify',
  'backup',
  'restore',
  'restore-images',
  'restore-drill',
  'bootstrap-platform-admin',
  'reencrypt-mfa',
  'pseudonymize-user',
  'export-user',
] as const;
type Command = (typeof COMMANDS)[number];

function print(value: unknown): void {
  process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
}

async function withOwner<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

function prismaMigrateDeploy(url: string): Promise<void> {
  const require = createRequire(import.meta.url);
  const cli = require.resolve('prisma/build/index.js');
  return new Promise((resolve, reject) => {
    // The child gets this environment (DATABASE_MIGRATION_URL is read by
    // prisma.config.ts); its output is Prisma's own (migration names only).
    const child = spawn(process.execPath, [cli, 'migrate', 'deploy'], {
      cwd: packageRoot,
      env: { ...process.env, DATABASE_MIGRATION_URL: prismaEngineUrl(url) },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`prisma migrate deploy exited with ${String(code)}`));
    });
  });
}

/** Findings that must stop a deployment (integrity findings are reported, not blocking). */
function blocking(report: InspectionReport): boolean {
  return report.findings.some((finding) => finding.check !== 'integrity');
}

async function migrate(url: string, appEnv: AppEnv): Promise<number> {
  // A-213: retired roles become WAITER in development and test only; elsewhere
  // the migration refuses and says why.
  const retired = await withOwner(url, (client) => convertRetiredRoles(client, appEnv));
  const line = describeRetiredRoles(retired, appEnv);
  if (line !== null) print(line);
  await prismaMigrateDeploy(url);
  const report = await withOwner(url, (client) => inspectDatabase(client));
  print({ ...report, snapshot: undefined });
  return blocking(report) ? 1 : 0;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value === '') throw new Error(`${name} is required`);
  return value;
}

async function provision(ownerUrl: string, appEnv: AppEnv): Promise<number> {
  const adminUrl = required('DATABASE_ADMIN_URL');
  const problem = isProductionLike(appEnv) ? transportProblem('postgres', adminUrl) : undefined;
  if (problem !== undefined) throw new Error(`DATABASE_ADMIN_URL ${problem}`);
  // The passwords are read from the URLs the services use: one place for each.
  const credentials = [
    credentialsOf(ownerUrl, 'tableflow'),
    credentialsOf(required('DATABASE_URL'), 'tableflow_app'),
    credentialsOf(required('WORKER_DATABASE_URL'), 'tableflow_worker'),
  ];
  print(await withOwner(adminUrl, (client) => provisionRoles(client, credentials)));
  return 0;
}

async function backup(url: string): Promise<number> {
  const env = loadBackupEnv();
  if (env.ageRecipient === undefined) throw new Error('BACKUP_AGE_RECIPIENT is required');
  const report = await runBackup({
    sourceUrl: url,
    recipient: env.ageRecipient,
    backups: s3ObjectStore(env.backups),
    images: env.images === undefined ? undefined : s3ObjectStore(env.images),
  });
  print(report);
  if (!report.ok) return 1;
  if (env.heartbeatUrl !== undefined) {
    // The address is a credential of the monitor: never in an error message.
    const told = await fetch(env.heartbeatUrl, { signal: AbortSignal.timeout(10_000) }).then(
      (response) => response.ok,
      () => false,
    );
    if (!told) {
      process.stderr.write('warning: the backup is good, but the monitor could not be told\n');
    }
  }
  return 0;
}

function identityFileOf(value: string | undefined): string {
  if (value === undefined) throw new Error('--identity-file <age private key> is required');
  if (!existsSync(value)) throw new Error('the --identity-file does not exist');
  return value;
}

async function restore(url: string, args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: { from: { type: 'string' }, 'identity-file': { type: 'string' } },
  });
  if (values.from === undefined)
    throw new Error('--from latest, or the key of a dump, is required');
  const report = await restoreBackup({
    backups: s3ObjectStore(loadBackupEnv().backups),
    from: values.from,
    identityFile: identityFileOf(values['identity-file']),
    targetUrl: url,
  });
  print({ ...report, inspection: { ...report.inspection, snapshot: undefined } });
  return report.ok ? 0 : 1;
}

async function restoreImageFiles(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: { 'identity-file': { type: 'string' } },
  });
  const identityFile = identityFileOf(values['identity-file']);
  const env = loadBackupEnv();
  if (env.images === undefined) throw new Error('S3_BUCKET and its keys are required');
  print(
    await restoreImages({
      backups: s3ObjectStore(env.backups),
      images: s3ObjectStore(env.images),
      identityFile,
    }),
  );
  return 0;
}

async function verify(url: string, args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: { snapshot: { type: 'string' }, compare: { type: 'string' } },
  });
  const compareWith =
    values.compare === undefined
      ? undefined
      : (JSON.parse(readFileSync(values.compare, 'utf8')) as DatabaseSnapshot);
  const report = await withOwner(url, (client) =>
    inspectDatabase(client, compareWith === undefined ? {} : { compareWith }),
  );
  if (values.snapshot !== undefined) {
    writeFileSync(values.snapshot, `${JSON.stringify(report.snapshot, null, 2)}\n`);
  }
  print(report);
  return report.ok ? 0 : 1;
}

async function drill(url: string, appEnv: AppEnv, args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      copy: { type: 'string' },
      keep: { type: 'boolean', default: false },
      'bin-dir': { type: 'string' },
    },
  });
  if (values.copy === undefined) throw new Error('--copy <database name> is required');
  // The target server comes from the environment, never the command line,
  // and is held to the same TLS rule as every other connection (A-163).
  const targetUrl = process.env.RESTORE_TARGET_URL ?? url;
  const problem = isProductionLike(appEnv) ? transportProblem('postgres', targetUrl) : undefined;
  if (problem !== undefined) throw new Error(`RESTORE_TARGET_URL ${problem}`);
  const report = await restoreDrill({
    sourceUrl: url,
    targetUrl,
    copyName: values.copy,
    keep: values.keep,
    ...(values['bin-dir'] === undefined ? {} : { binDir: values['bin-dir'] }),
  });
  print(report);
  return report.ok ? 0 : 1;
}

async function bootstrap(
  url: string,
  webOrigin: string | undefined,
  args: readonly string[],
): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      email: { type: 'string' },
      name: { type: 'string' },
      additional: { type: 'boolean', default: false },
      'link-file': { type: 'string' },
      'print-link': { type: 'boolean', default: false },
    },
  });
  if (webOrigin === undefined) throw new Error('WEB_ORIGIN must be set (the link points there)');
  // The link is a credential for 60 minutes: it must not land in a job log by
  // default (logs are read by more people and kept longer than that).
  const linkFile = values['link-file'];
  if (linkFile === undefined && !values['print-link']) {
    throw new Error(
      'choose where the one-time link goes: --link-file <path> (written 0600) or --print-link (only from an interactive terminal whose output is not collected)',
    );
  }
  // The file is created (exclusively, 0600) BEFORE the account: if it cannot
  // be, nothing is created and nothing is left without its link.
  const file = linkFile === undefined ? undefined : openSync(linkFile, 'wx', 0o600);
  let created: Awaited<ReturnType<typeof bootstrapPlatformAdmin>>;
  try {
    created = await withOwner(url, (client) =>
      bootstrapPlatformAdmin(client, {
        email: values.email ?? '',
        name: values.name ?? '',
        additional: values.additional,
      }),
    );
  } catch (error) {
    if (file !== undefined && linkFile !== undefined) {
      closeSync(file);
      rmSync(linkFile, { force: true });
    }
    throw error;
  }
  // The one place the token exists in clear: hand it to the administrator once.
  const link = `${webOrigin}/reset-password#token=${created.token}`;
  const opened = `Open within ${String(created.expiresInMinutes)} minutes to set the password (the second factor is set up at the first sign-in)`;
  if (file === undefined) {
    print(`Platform administrator created. ${opened}:\n${link}`);
  } else {
    writeSync(file, `${link}\n`);
    closeSync(file);
    print(
      `Platform administrator created. The link is in ${linkFile ?? ''}. ${opened}; then delete the file.`,
    );
  }
  return 0;
}

async function reencrypt(url: string): Promise<number> {
  const current = process.env.MFA_ENCRYPTION_KEY;
  if (current === undefined || current === '') throw new Error('MFA_ENCRYPTION_KEY must be set');
  const previous = (process.env.MFA_PREVIOUS_ENCRYPTION_KEYS ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter((key) => key !== '');
  let ring: MfaKeyring;
  try {
    ring = mfaKeyring(current, previous);
  } catch {
    // Never echo a key.
    throw new Error(
      'MFA_ENCRYPTION_KEY and MFA_PREVIOUS_ENCRYPTION_KEYS must be base64 of 32 bytes',
    );
  }
  const report = await withOwner(url, (client) => reencryptMfaSecrets(client, ring));
  print(report);
  // Previous keys may be removed from the configuration only after failed: 0.
  return report.failed === 0 ? 0 : 1;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function userIdFrom(values: { 'user-id'?: string }): string | undefined {
  const userId = values['user-id']?.toLowerCase();
  if (userId === undefined || !UUID.test(userId)) {
    process.stderr.write('--user-id must be the UUID of the user\n');
    return undefined;
  }
  return userId;
}

/** Refusals are reported as JSON with a code (and venue ids), never with personal data. */
function privacyRefusal(error: unknown): number {
  if (!(error instanceof UserPrivacyError)) throw error;
  print({ ok: false, code: error.code, message: error.message, venueIds: error.venueIds });
  return 1;
}

async function pseudonymize(url: string, args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: { 'user-id': { type: 'string' }, confirm: { type: 'boolean' } },
  });
  const userId = userIdFrom(values);
  if (userId === undefined) return 2;
  if (values.confirm !== true) {
    process.stderr.write(
      'pseudonymisation cannot be undone: run `ops export-user` first if the person asked for their data, then repeat with --confirm\n',
    );
    return 2;
  }
  try {
    print({ ok: true, ...(await withOwner(url, (client) => pseudonymiseUser(client, userId))) });
    return 0;
  } catch (error) {
    return privacyRefusal(error);
  }
}

async function exportUserData(url: string, args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: { 'user-id': { type: 'string' }, out: { type: 'string' } },
  });
  const userId = userIdFrom(values);
  if (userId === undefined) return 2;
  if (values.out === undefined) {
    // Personal data never goes to stdout (job logs keep it).
    process.stderr.write('--out FILE is required (the export is personal data)\n');
    return 2;
  }
  try {
    const data = await withOwner(url, (client) => exportUser(client, userId));
    writeFileSync(values.out, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    print({ ok: true, userId, out: values.out });
    return 0;
  } catch (error) {
    return privacyRefusal(error);
  }
}

async function main(): Promise<number> {
  if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);
  const [command, ...args] = process.argv.slice(2);
  if (!COMMANDS.includes(command as Command)) {
    process.stderr.write(`usage: ops <${COMMANDS.join(' | ')}> [options]\n`);
    return 2;
  }
  const env = loadToolingEnv();
  if (command === 'bootstrap-platform-admin' && !isProductionLike(env.appEnv)) {
    // Development has seeded accounts; this is for real environments only.
    print('note: APP_ENV is not staging/production');
  }
  switch (command as Command) {
    case 'provision-roles':
      return provision(env.databaseMigrationUrl, env.appEnv);
    case 'backup':
      return backup(env.databaseMigrationUrl);
    case 'restore':
      return restore(env.databaseMigrationUrl, args);
    case 'restore-images':
      return restoreImageFiles(args);
    case 'migrate':
      return migrate(env.databaseMigrationUrl, env.appEnv);
    case 'verify':
      return verify(env.databaseMigrationUrl, args);
    case 'restore-drill':
      return drill(env.databaseMigrationUrl, env.appEnv, args);
    case 'bootstrap-platform-admin':
      return bootstrap(env.databaseMigrationUrl, env.webOrigin, args);
    case 'reencrypt-mfa':
      return reencrypt(env.databaseMigrationUrl);
    case 'pseudonymize-user':
      return pseudonymize(env.databaseMigrationUrl, args);
    case 'export-user':
      return exportUserData(env.databaseMigrationUrl, args);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // Configuration errors name variables, never values; other errors their message only.
    const message =
      error instanceof EnvValidationError || error instanceof Error ? error.message : 'ops failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  },
);
