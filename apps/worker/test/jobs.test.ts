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
import { type JobName, MaintenanceJobs, NOTE_REDACTION_BATCH } from '../src/jobs.ts';
import { WorkerMetrics } from '../src/metrics.ts';
import { FAILING_ALARM_AFTER, MaintenanceScheduler, scheduleOf } from '../src/scheduler.ts';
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

const ENV = {
  guestSessionRetentionDays: 30,
  outboxRetentionHours: 72,
  outboxAlertSeconds: 30,
  orderNoteRetentionDays: 30,
};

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

  it('cleanup: retention of sessions, keys, published events, security notifications and auth data, with counts', async () => {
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
    // A-204: one security notification past its 30 days, one within them.
    const oldNotice = uuidv7();
    const newNotice = uuidv7();
    await db.owner.query(
      `INSERT INTO security_notifications (id, user_id, kind, device, occurred_at)
       VALUES ($1, $3, 'NEW_DEVICE', 'phone/safari', now() - interval '31 days'),
              ($2, $3, 'NEW_DEVICE', 'phone/safari', now() - interval '29 days')`,
      [oldNotice, newNotice, a.ownerUserId],
    );
    const log = capturedLogger();
    const result = await new MaintenanceJobs(workerDb, log.logger, ENV).run('cleanup');
    expect(result.deletedSessions).toBeGreaterThanOrEqual(1);
    expect(result.securityNotifications).toBeGreaterThanOrEqual(1);
    const notices = await db.owner.query<{ id: string }>(
      'SELECT id FROM security_notifications WHERE id = ANY($1::uuid[])',
      [[oldNotice, newNotice]],
    );
    expect(notices.rows.map((row) => row.id)).toEqual([newNotice]);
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

describe('note retention (A-201 part 4)', () => {
  const DAY = 86_400;

  it('removes the notes of orders older than ORDER_NOTE_RETENTION_DAYS, counts them, logs no text; idempotent', async () => {
    const a = await venue();
    const marker = `m-${uuidv7()}`;
    const old = await insertOrder(db.owner, a, {
      guestNote: `Alergija ${marker}`,
      ageSeconds: 31 * DAY,
    });
    await db.owner.query(
      `INSERT INTO order_item_notes (id, venue_id, order_item_id, note) VALUES ($1, $2, $3, $4)`,
      [uuidv7(), a.venueId, old.itemId, `Bez ${marker}`],
    );
    const young = await insertOrder(db.owner, a, {
      guestNote: `Mlado ${marker}`,
      ageSeconds: 29 * DAY,
    });
    const log = capturedLogger();
    const metrics = new WorkerMetrics(workerDb, () => undefined);
    const jobs = new MaintenanceJobs(workerDb, log.logger, ENV, metrics);

    const result = await jobs.run('redactNotes');
    expect(result.orders).toBeGreaterThanOrEqual(1);
    expect(result.notes).toBeGreaterThanOrEqual(2);
    expect(result.more).toBe(false);
    const rows = await db.owner.query<{
      id: string;
      guest_note: string | null;
      reason: string | null;
    }>(`SELECT id, guest_note, notes_redaction_reason AS reason FROM orders WHERE id = ANY($1)`, [
      [old.orderId, young.orderId],
    ]);
    const byId = Object.fromEntries(rows.rows.map((row) => [row.id, row]));
    expect(byId[old.orderId]).toMatchObject({ guest_note: null, reason: 'RETENTION' });
    expect(byId[young.orderId]?.guest_note).toContain(marker);
    const counted = await metrics.registry.getSingleMetricAsString(
      'tableflow_order_notes_redacted_total',
    );
    expect(counted).toMatch(
      new RegExp(`tableflow_order_notes_redacted_total ${String(result.notes)}`),
    );
    expect(log.lines.find((line) => line.metric === 'order_notes_redacted')).toMatchObject({
      level: 'info',
      orders: result.orders,
      notes: result.notes,
    });
    expect(JSON.stringify(log.lines)).not.toContain(marker);

    // A second run finds nothing.
    expect(await jobs.run('redactNotes')).toEqual({ orders: 0, notes: 0, more: false });
  });

  it('works through a backlog in batches within one run', async () => {
    const a = await venue();
    for (let i = 0; i < 3; i += 1) {
      await insertOrder(db.owner, a, { guestNote: 'Stara', ageSeconds: 90 * DAY });
    }
    const calls: number[] = [];
    const counting = {
      redactOrderNotes: async (days: number, batch: number) => {
        const rows = await workerDb.redactOrderNotes(days, batch);
        calls.push(rows.reduce((sum, row) => sum + row.orders, 0));
        return rows;
      },
    } as unknown as WorkerDb;
    const result = await new MaintenanceJobs(counting, capturedLogger().logger, ENV).run(
      'redactNotes',
    );
    expect(result.orders).toBeGreaterThanOrEqual(3);
    expect(calls.at(-1)).toBeLessThan(NOTE_REDACTION_BATCH);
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
      { escalate: 200, cleanup: 60_000, reconcile: 60_000, analytics: 60_000, redactNotes: 60_000 },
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
        ['redactNotes', 60_000],
      ]);
      await eventually(
        () => runs.filter((name) => name === 'escalate').length >= 3,
        8000,
        'three ticks',
      );
      // Declaring again (another instance, a restart) does not add schedules.
      await scheduler.start();
      expect(await scheduler.maintenanceQueue.getJobSchedulersCount()).toBe(5);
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
      {
        escalate: 60_000,
        cleanup: 3_600_000,
        reconcile: 3_600_000,
        analytics: 3_600_000,
        redactNotes: 3_600_000,
      },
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
      const reportedDeadLetters = errors.reports.filter(
        (report) => report.context?.kind === 'job_dead_letter',
      );
      expect(reportedDeadLetters).toHaveLength(deadLetters.length);
      // Three failed attempts in a row also raise the "failing" alarm (once).
      expect(log.lines.some((line) => line.alert === 'maintenance_job_failing')).toBe(true);
    } finally {
      await scheduler.stop();
      await scheduler.maintenanceQueue.obliterate({ force: true }).catch(() => undefined);
      connection.disconnect();
    }
  }, 30_000);

  it('three failed attempts in a row raise the alarm once; a success resets the count', async (context) => {
    if (redis === undefined) return context.skip();
    const log = capturedLogger();
    const errors = recordingReporter();
    const metrics = new WorkerMetrics(workerDb, () => undefined);
    const connection = redis.duplicate({ maxRetriesPerRequest: null });
    const scheduler = new MaintenanceScheduler(
      connection,
      {} as MaintenanceJobs,
      log.logger,
      scheduleOf({
        escalationIntervalSeconds: 5,
        cleanupIntervalMinutes: 60,
        analyticsIntervalSeconds: 60,
      }),
      `tableflow-test-${randomUUID()}`,
      metrics,
      errors.reporter,
    );
    const alarms = () => log.lines.filter((line) => line.alert === 'maintenance_job_failing');
    const boom = new Error('database unavailable');
    for (let i = 1; i < FAILING_ALARM_AFTER; i += 1)
      scheduler.recordOutcome('redactNotes', false, boom);
    expect(alarms()).toHaveLength(0);
    scheduler.recordOutcome('redactNotes', false, boom);
    expect(alarms()).toEqual([
      expect.objectContaining({ level: 'error', job: 'redactNotes', failures_in_a_row: 3 }),
    ]);
    expect(errors.reports.map((report) => report.context)).toEqual([
      { kind: 'job_failing', job: 'redactNotes' },
    ]);
    // Once, not on every further failure.
    scheduler.recordOutcome('redactNotes', false, boom);
    expect(alarms()).toHaveLength(1);
    // Another job counts on its own; a success resets.
    scheduler.recordOutcome('cleanup', false, boom);
    scheduler.recordOutcome('redactNotes', true);
    for (let i = 0; i < FAILING_ALARM_AFTER - 1; i += 1)
      scheduler.recordOutcome('redactNotes', false, boom);
    expect(alarms()).toHaveLength(1);
    await scheduler.maintenanceQueue.close();
    connection.disconnect();
  });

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
      // Every hour, whatever the environment (A-201 part 4).
      redactNotes: 3_600_000,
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
