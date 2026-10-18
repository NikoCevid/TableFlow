import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * After `next build`: the browser bundle must not contain the value of any
 * server-side secret of the build environment (A-152). Only NEXT_PUBLIC_*
 * variables may reach the browser; this catches a secret that was inlined
 * by mistake (a wrong prefix, an import of server code into a client module).
 *
 * Prints variable NAMES only, never values. Exit code 1 on a finding.
 */
const SECRET_NAMES = [
  'DATABASE_URL',
  'DATABASE_MIGRATION_URL',
  'WORKER_DATABASE_URL',
  'REDIS_URL',
  'IP_HASH_SECRET',
  'MFA_ENCRYPTION_KEY',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
];
const MIN_LENGTH = 8;

// The same environment the e2e build had (e2e/env.ts: the root .env, else .env.example).
for (const file of ['.env', '.env.example']) {
  const path = new URL(`../../../${file}`, import.meta.url).pathname;
  if (existsSync(path)) process.loadEnvFile(path);
}

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const root = new URL('../.next/static', import.meta.url).pathname;
const secrets = SECRET_NAMES.flatMap((name) => {
  const value = process.env[name];
  return value !== undefined && value.length >= MIN_LENGTH ? [{ name, value }] : [];
});
if (secrets.length === 0) {
  process.stderr.write('check-bundle: no secret values in the environment to look for\n');
  process.exit(1);
}
const findings: string[] = [];
const scanned = files(root);
for (const file of scanned) {
  const content = readFileSync(file, 'utf8');
  for (const secret of secrets) {
    if (content.includes(secret.value))
      findings.push(`${secret.name} in ${file.slice(root.length + 1)}`);
  }
}
if (findings.length > 0) {
  process.stderr.write(
    `check-bundle: server secrets in the browser bundle:\n${findings.join('\n')}\n`,
  );
  process.exit(1);
}
process.stdout.write(
  `check-bundle: ${String(scanned.length)} files, ${String(secrets.length)} secrets looked for, none found\n`,
);
