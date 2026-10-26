import { randomUUID } from 'node:crypto';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  insertOrder,
  randomTokenHash,
} from '@tableflow/database/testing';
import { uuidv7 } from '@tableflow/shared';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerDb } from '../src/db.ts';
import { startHealthServer } from '../src/health.ts';
import { type JobName, MaintenanceJobs } from '../src/jobs.ts';
import { MaintenanceScheduler, scheduleOf } from '../src/scheduler.ts';
import { capturedLogger, eventually, redisOrUndefined } from './support/index.ts';
import { recordingReporter } from './support/errors.ts';

let db: TestDatabase;
let workerDb: WorkerDb;
let redis: Redis | undefined;

beforeAll(async () => {
  db = await createTestDatabase('worker_jobs');
  workerDb = new WorkerDb(db.workerUrl);
  redis = await redisOrUndefined();
});

afterAll(async () => {
  redis?.disconnect();
  await workerDb.close();
  await db.drop();
});

let fixtureCounter = 0;
const venue = async (): Promise<VenueFixture> => {
  fixtureCounter += 1;
  return createVenueFixture(db.owner, `J${String(fixtureCounter)}`);
};

const ENV = { guestSessionRetentionDays: 30, outboxRetentionHours: 72, outboxAlertSeconds: 30 };

describe('maintenance jobs', () => {
  it('escalate: one event per overdue order, logged as a metric; idempotent', async () => {
    const a = await venue();
    await db.owner.query('UPDATE venues SET unacknowledged_alert_seconds = 10 WHERE id = $1', [
      a.venueId,
    ]);
    const order = await insertOrder(db.owner, a, { ageSeconds: 60 });
    const log = capturedLogger();
    const jobs = new MaintenanceJobs(workerDb, log.logger, ENV);

    const first = await jobs.run('escalate');
    expect(first.escalated).toBeGreaterThanOrEqual(1);
    expect(
      log.lines.some(
        (line) =>
          line.metric === 'order_unacknowledged_escalated' && line.orderId === order.orderId,
      ),
    ).toBe(true);
    expect(await jobs.run('escalate')).toEqual({ escalated: 0 });
  });

  it('cleanup: retention of sessions, keys, published events and auth data, with counts', async () => {
    const a = await venue();
    const oldSession = uuidv7();
    await db.owner.query(
      `INSERT INTO guest_sessions (id, venue_id, table_id, qr_code_id, token_hash, expires_at, ip_hash, created_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, now() - interval '40 days', $6, now() - interval '41 days', now() - interval '41 days')`,
      [oldSession, a.venueId, a.tableId, a.qrCodeId, randomTokenHash(), randomTokenHash()],
    );
    await db.owner.query(
      `INSERT INTO idempotency_keys (id, venue_id, scope, key, request_hash, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() - interval '3 days', now() - interval '2 days')`,
      [uuidv7(), a.venueId, `guest_order:${uuidv7()}`, randomUUID(), randomTokenHash()],
    );
    const log = capturedLogger();
    const result = await new MaintenanceJobs(workerDb, log.logger, ENV).run('cleanup');
    expect(result.deletedSessions).toBeGreaterThanOrEqual(1);
    expect(result.idempotencyKeys).toBeGreaterThanOrEqual(1);
    expect(result).toHaveProperty('outboxEvents');
    expect(result).toHaveProperty('authSessions');
    expect(
      (await db.owner.query('SELECT 1 FROM guest_sessions WHERE id = $1', [oldSession])).rowCount,
    ).toBe(0);
    expect(log.lines.find((line) => line.metric === 'retention_cleanup')).toBeDefined();
  });

  it('reconcile: raises the alarm when the oldest pending event is too old', async () => {
    const a = await venue();
    await db.owner.query(
      `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload, created_at)
       VALUES ($1, $2, next_venue_event_seq($2), 'order.created', 'order', $3, '{"version":0}', now() - interval '5 minutes')`,
      [uuidv7(), a.venueId, uuidv7()],
    );
    const log = capturedLogger();
    const result = await new MaintenanceJobs(workerDb, log.logger, ENV).run('reconcile');
    expect(result.stalled).toBe(true);
    expect(log.lines.find((line) => line.alert === 'outbox_stalled')).toMatchObject({
      level: 'error',
      metric: 'outbox_backlog',
    });
    // Published: the alarm stops.
    await db.owner.query('UPDATE outbox_events SET published_at = now() WHERE venue_id = $1', [
      a.venueId,
    ]);
    await db.owner.query(
      'UPDATE outbox_events SET published_at = now() WHERE published_at IS NULL',
    );
    expect(
      (await new MaintenanceJobs(workerDb, capturedLogger().logger, ENV).run('reconcile')).stalled,
    ).toBe(false);
  });

  it('analytics: aggregates the changed business days, logged as a metric; idempotent', async () => {
    const a = await venue();
    await insertOrder(db.owner, a, { businessDate: '2026-08-01', quantity: 2 });
    await insertOrder(db.owner, a, { businessDate: '2026-08-02' });
    const log = capturedLogger();
    const jobs = new MaintenanceJobs(workerDb, log.logger, ENV);
    const result = await jobs.run('analytics');
    expect(result.days).toBeGreaterThanOrEqual(2);
    expect(result.more).toBe(false);
    expect(result.failed).toBe(0);
    expect(log.lines.find((line) => line.metric === 'analytics_rollup')).toBeDefined();
    const rows = await db.owner.query<{ business_date: string; orders_placed: number }>(
      `SELECT to_char(business_date, 'YYYY-MM-DD') AS business_date, orders_placed
         FROM analytics_daily WHERE venue_id = $1 ORDER BY 1`,
      [a.venueId],
    );
    expect(rows.rows).toEqual([
      { business_date: '2026-08-01', orders_placed: 1 },
      { business_date: '2026-08-02', orders_placed: 1 },
    ]);
    expect(await jobs.run('analytics')).toEqual({ days: 0, failed: 0, more: false });
  });
});

describe('scheduling (BullMQ)', () => {
  it('declares one scheduler per job with the configured intervals, and runs them', async (context) => {
    if (redis === undefined) return context.skip();
    const queueName = `tableflow-test-${randomUUID()}`;
    const runs: JobName[] = [];
    const jobs = {
      run: (name: JobName) => {
        runs.push(name);
        return Promise.resolve({});
      },
    } as unknown as MaintenanceJobs;
    const connection = redis.duplicate({ maxRetriesPerRequest: null });
    const scheduler = new MaintenanceScheduler(
      connection,
      jobs,
      capturedLogger().logger,
      { escalate: 200, cleanup: 60_000, reconcile: 60_000, analytics: 60_000 },
      queueName,
    );
    try {
      await scheduler.start();
      const schedulers = await scheduler.maintenanceQueue.getJobSchedulers();
      expect(schedulers.map((entry) => [entry.key, Number(entry.every)]).sort()).toEqual([
        ['analytics', 60_000],
        ['cleanup', 60_000],
        ['escalate', 200],
        ['reconcile', 60_000],
      ]);
      await eventually(
        () => runs.filter((name) => name === 'escalate').length >= 3,
        8000,
        'three ticks',
      );
      // Declaring again (another instance, a restart) does not add schedules.
      await scheduler.start();
      expect(await scheduler.maintenanceQueue.getJobSchedulersCount()).toBe(4);
    } finally {
      await scheduler.stop();
      await scheduler.maintenanceQueue.obliterate({ force: true }).catch(() => undefined);
      connection.disconnect();
    }
  });

  it('a job that keeps failing is retried, then kept in the failed set with an alarm', async (context) => {
    if (redis === undefined) return context.skip();
    const queueName = `tableflow-test-${randomUUID()}`;
    const jobs = {
      run: () => Promise.reject(new Error('database unavailable')),
    } as unknown as MaintenanceJobs;
    const log = capturedLogger();
    const errors = recordingReporter();
    const connection = redis.duplicate({ maxRetriesPerRequest: null });
    const scheduler = new MaintenanceScheduler(
      connection,
      jobs,
      log.logger,
      { escalate: 60_000, cleanup: 3_600_000, reconcile: 3_600_000, analytics: 3_600_000 },
      queueName,
      undefined,
      errors.reporter,
    );
    try {
      await scheduler.start();
      await eventually(
        () => log.lines.some((line) => line.alert === 'maintenance_job_dead_letter'),
        15_000,
        'dead letter alarm',
      );
      const retries = log.lines.filter((line) => line.msg === 'maintenance job failed; retrying');
      expect(retries.length).toBeGreaterThanOrEqual(2);
      expect(await scheduler.maintenanceQueue.getFailedCount()).toBeGreaterThanOrEqual(1);
      // Only the dead letter is reported, never a retry.
      const deadLetters = log.lines.filter((line) => line.alert === 'maintenance_job_dead_letter');
      expect(errors.reports).toHaveLength(deadLetters.length);
      expect(errors.reports[0]?.context).toMatchObject({ kind: 'job_dead_letter' });
    } finally {
      await scheduler.stop();
      await scheduler.maintenanceQueue.obliterate({ force: true }).catch(() => undefined);
      connection.disconnect();
    }
  }, 30_000);

  it('the schedule follows the environment', () => {
    expect(
      scheduleOf({
        escalationIntervalSeconds: 5,
        cleanupIntervalMinutes: 60,
        analyticsIntervalSeconds: 120,
      }),
    ).toEqual({
      escalate: 5000,
      cleanup: 3_600_000,
      reconcile: 60_000,
      analytics: 120_000,
    });
  });
});

describe('health endpoint', () => {
  it('liveness always; readiness only when PostgreSQL and Redis answer', async () => {
    let redisUp = true;
    const server = await startHealthServer(0, {
      postgres: () => workerDb.ping(),
      redis: () => (redisUp ? Promise.resolve() : Promise.reject(new Error('down'))),
    });
    try {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const get = (path: string) => fetch(`http://127.0.0.1:${String(port)}${path}`);
      expect((await get('/health')).status).toBe(200);
      const ready = await get('/ready');
      expect(ready.status).toBe(200);
      expect(await ready.json()).toEqual({
        status: 'ok',
        checks: { postgres: 'ok', redis: 'ok' },
      });
      redisUp = false;
      const notReady = await get('/ready');
      expect(notReady.status).toBe(503);
      expect(await notReady.json()).toEqual({
        status: 'unavailable',
        checks: { postgres: 'ok', redis: 'failed' },
      });
      expect((await get('/anything')).status).toBe(404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
