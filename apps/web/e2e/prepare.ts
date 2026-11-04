import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Redis } from 'ioredis';
import pg from 'pg';
import { E2E_DATABASE, REPOSITORY_ROOT, e2eEnv, onE2eDatabase } from './env.ts';
import { STATE_FILE, type SeedState } from './state.ts';

/**
 * A fresh database for the run: dropped, created, migrated and seeded with
 * the development data (demo venue, users, QR codes). Run before Playwright.
 */
async function main(): Promise<void> {
  const env = e2eEnv();
  const admin = new pg.Client({
    connectionString: onE2eDatabase(env.DATABASE_MIGRATION_URL, 'postgres'),
  });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${E2E_DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${E2E_DATABASE}`);
  } finally {
    await admin.end();
  }

  // Rate-limit counters are keyed by the seeded (deterministic) user ids:
  // a previous run's counters must not leak into this one.
  const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await redis.connect();
    await redis.flushdb();
  } finally {
    redis.disconnect();
  }

  const run = (script: string) =>
    execFileSync('pnpm', [script], {
      cwd: REPOSITORY_ROOT,
      env: { ...process.env, ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      // Windows: pnpm is pnpm.cmd, which only a shell runs (the script names are fixed).
      shell: process.platform === 'win32',
    });
  run('db:migrate:offline');
  const seeded = run('db:seed');

  const tokens = [...seeded.matchAll(/Stol (\S+): \S+\/t\/([A-Za-z0-9_-]{43})/g)].map((m) => ({
    table: m[1] ?? '',
    token: m[2] ?? '',
  }));
  const password = /^\s+password\s+(\S+)\s*$/m.exec(seeded)?.[1];
  const email = (role: string) =>
    new RegExp(`^\\s+${role}\\s+(\\S+@\\S+)\\s*$`, 'm').exec(seeded)?.[1];
  const state: SeedState = {
    password: password ?? '',
    owner: email('owner') ?? '',
    manager: email('manager') ?? '',
    platformAdmin: email('platformAdmin') ?? '',
    waiter: email('waiter') ?? '',
    tokens,
  };
  if (
    [state.password, state.owner, state.manager, state.platformAdmin, state.waiter].includes('') ||
    tokens.length < 3
  ) {
    throw new Error('the seed output did not contain the expected users and QR codes');
  }
  mkdirSync(new URL('.', STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
