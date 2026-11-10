import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import pg from 'pg';

/**
 * Load test runner (phase 10). A fresh database `tableflow_load`, the real API
 * and worker (as in production: Redis, the worker role, the outbox), then k6
 * (load/orders.k6.js), then checks that nothing was lost or duplicated:
 *
 *  - every event was published (the outbox drained);
 *  - the database has exactly the orders k6 saw created, numbered 1..N per
 *    business day without a gap;
 *  - the analytics caught up and count the same orders.
 *
 *   pnpm load            (needs k6 on PATH, or K6=/path/to/k6)
 */
const root = fileURLToPath(new URL('../', import.meta.url));
for (const file of ['.env', '.env.example']) {
  if (existsSync(`${root}${file}`)) process.loadEnvFile(`${root}${file}`);
}

const WINDOWS = process.platform === 'win32';
const DATABASE = 'tableflow_load';
const PORTS = { api: 3201, worker: 3202 } as const;
const ORIGIN = 'http://localhost:3200';
const API = `http://localhost:${String(PORTS.api)}/api/v1`;
// With the default limits (part of what is tested: one café's Wi-Fi), 50 guests
// stay under the per-address order limit (600 / 10 min). A bigger GUESTS needs
// RATE_LIMIT_OVERRIDES in the environment, or it measures the limit instead.
const GUESTS = process.env.GUESTS ?? '50';
const SERVICE_DURATION = process.env.SERVICE_DURATION ?? '3m';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}
const onDatabase = (url: string, database = DATABASE) => {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
};
const onRedisDatabase = (url: string, index: number) => {
  const parsed = new URL(url);
  parsed.pathname = `/${String(index)}`;
  return parsed.toString();
};

const env = {
  APP_ENV: 'development',
  NODE_ENV: 'production',
  DATABASE_URL: onDatabase(required('DATABASE_URL')),
  DATABASE_MIGRATION_URL: onDatabase(required('DATABASE_MIGRATION_URL')),
  WORKER_DATABASE_URL: onDatabase(required('WORKER_DATABASE_URL')),
  REDIS_URL: onRedisDatabase(required('REDIS_URL'), 6),
  API_PORT: String(PORTS.api),
  WORKER_HEALTH_PORT: String(PORTS.worker),
  WEB_ORIGIN: ORIGIN,
  LOG_LEVEL: 'warn',
  IP_HASH_SECRET: required('IP_HASH_SECRET'),
  MFA_ENCRYPTION_KEY: required('MFA_ENCRYPTION_KEY'),
  // Staff need no second factor (A-192); kept off so nothing in the run asks for one.
  MFA_ENFORCEMENT: 'false',
  TRUST_PROXY_HOPS: '0',
  EMAIL_PROVIDER: 'console',
  STORAGE_PROVIDER: 'local',
  STORAGE_LOCAL_DIR: '.data/load-storage',
  WORKER_ANALYTICS_INTERVAL_SECONDS: '10',
  ...(process.env.RATE_LIMIT_OVERRIDES === undefined
    ? {}
    : { RATE_LIMIT_OVERRIDES: process.env.RATE_LIMIT_OVERRIDES }),
} satisfies Record<string, string>;

const sleep = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function prepare(): Promise<{ password: string; owner: string; waiter: string }> {
  const admin = new pg.Client({
    connectionString: onDatabase(env.DATABASE_MIGRATION_URL, 'postgres'),
  });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DATABASE}`);
  } finally {
    await admin.end();
  }
  const redis = new Redis(env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await redis.connect();
    await redis.flushdb();
  } finally {
    redis.disconnect();
  }
  const run = (script: string) =>
    execFileSync('pnpm', [script], {
      cwd: root,
      env: { ...process.env, ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      // Windows: pnpm is pnpm.cmd, which only a shell runs (the script names are fixed).
      shell: WINDOWS,
    });
  run('db:migrate:offline');
  const seeded = run('db:seed');
  const value = (pattern: RegExp) => pattern.exec(seeded)?.[1] ?? '';
  return {
    password: value(/^\s+password\s+(\S+)\s*$/m),
    owner: value(/^\s+owner\s+(\S+@\S+)\s*$/m),
    waiter: value(/^\s+waiter\s+(\S+@\S+)\s*$/m),
  };
}

function start(name: string, filter: string): ChildProcess {
  const child = spawn('pnpm', ['--filter', filter, 'start'], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'ignore', 'inherit'],
    detached: !WINDOWS,
    shell: WINDOWS,
  });
  child.on('exit', (code) => {
    if (code !== null && code !== 0) process.stderr.write(`${name} exited with ${String(code)}\n`);
  });
  return child;
}

async function waitFor(url: string, what: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`${what} did not start`);
    await sleep(500);
  }
}

async function until(
  db: pg.Client,
  sql: string,
  done: (value: number) => boolean,
  timeoutMs: number,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = Number((await db.query<{ n: string }>(sql)).rows[0]?.n);
    if (done(value) || Date.now() > deadline) return value;
    await sleep(1000);
  }
}

interface Summary {
  readonly metrics: Record<
    string,
    { readonly count?: number; readonly values?: Record<string, number> } & Record<string, unknown>
  >;
}

async function main(): Promise<void> {
  const seed = await prepare();
  const children = [start('api', '@tableflow/api'), start('worker', '@tableflow/worker')];
  const stop = () => {
    for (const child of children) {
      if (child.pid !== undefined) {
        try {
          if (WINDOWS) execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F']);
          else process.kill(-child.pid, 'SIGTERM');
        } catch {
          // already gone
        }
      }
    }
  };
  process.on('exit', stop);
  // Ctrl-C or a CI cancellation: stop the API and the worker too.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      stop();
      process.exit(130);
    });
  }
  let failed = false;
  try {
    await waitFor(`${API}/health`, 'API');
    await waitFor(`http://localhost:${String(PORTS.worker)}/ready`, 'worker');

    const resultsDir = `${root}load/results`;
    mkdirSync(resultsDir, { recursive: true });
    const summaryFile = `${resultsDir}/summary.json`;
    const k6 = process.env.K6 ?? 'k6';
    try {
      execFileSync(
        k6,
        ['run', '--quiet', '--summary-export', summaryFile, `${root}load/orders.k6.js`],
        {
          stdio: 'inherit',
          env: {
            ...process.env,
            API,
            ORIGIN,
            OWNER_EMAIL: seed.owner,
            WAITER_EMAIL: seed.waiter,
            PASSWORD: seed.password,
            GUESTS,
            SERVICE_DURATION,
          },
        },
      );
    } catch {
      failed = true; // thresholds crossed; the checks below still run
      process.stderr.write('k6: thresholds were not met\n');
    }

    const summary = JSON.parse(readFileSync(summaryFile, 'utf8')) as Summary;
    const created = summary.metrics.orders_created?.count ?? 0;

    const db = new pg.Client({ connectionString: env.DATABASE_MIGRATION_URL });
    await db.connect();
    try {
      const pending = await until(
        db,
        'SELECT count(*) AS n FROM outbox_events WHERE published_at IS NULL',
        (n) => n === 0,
        30_000,
      );
      const marked = await until(
        db,
        'SELECT count(*) AS n FROM analytics_dirty_days',
        (n) => n === 0,
        60_000,
      );
      const orders = Number(
        (await db.query<{ n: string }>('SELECT count(*) AS n FROM orders')).rows[0]?.n,
      );
      const gaps = Number(
        (
          await db.query<{ n: string }>(
            `SELECT count(*) AS n FROM (
               SELECT venue_id, business_date FROM orders
                GROUP BY venue_id, business_date HAVING max(number) <> count(*)) AS g`,
          )
        ).rows[0]?.n,
      );
      const counted = Number(
        (
          await db.query<{ n: string }>(
            'SELECT COALESCE(sum(orders_placed), 0) AS n FROM analytics_daily',
          )
        ).rows[0]?.n,
      );
      const results = {
        ordersSeenByK6: created,
        ordersInDatabase: orders,
        unpublishedEvents: pending,
        businessDaysWithNumberGaps: gaps,
        analyticsDaysPending: marked,
        ordersInAnalytics: counted,
      };
      process.stdout.write(`\nload checks: ${JSON.stringify(results, null, 2)}\n`);
      const ok =
        created > 0 &&
        orders === created &&
        pending === 0 &&
        gaps === 0 &&
        marked === 0 &&
        counted === orders;
      if (!ok) {
        failed = true;
        process.stderr.write('load checks FAILED\n');
      }
    } finally {
      await db.end();
    }
  } finally {
    stop();
  }
  process.exit(failed ? 1 : 0);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
