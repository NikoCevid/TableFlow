import type { WorkerEnv } from '@tableflow/config';
import type { WorkerDb } from './db.ts';
import type { WorkerLogger } from './logger.ts';

/** Rows per cleanup call: small enough for short transactions, looped until done. */
const CLEANUP_BATCH = 5000;
/** Upper bound of loops per cleanup run, so one run cannot go on forever. */
const MAX_CLEANUP_ROUNDS = 200;
const ESCALATION_BATCH = 500;
/** Business days aggregated per call (one short transaction each). */
const ANALYTICS_BATCH = 50;
/** Upper bound of calls per run; what is left waits for the next run. */
const MAX_ANALYTICS_ROUNDS = 100;

export type JobName = 'escalate' | 'cleanup' | 'reconcile' | 'analytics';

export const JOB_NAMES: readonly JobName[] = ['escalate', 'cleanup', 'reconcile', 'analytics'];

export type JobResult = Readonly<Record<string, number | boolean>>;

/**
 * The periodic maintenance jobs. Each is idempotent: running it twice, or two
 * workers running it at once, has the same effect as running it once (the
 * database functions guarantee it). Scheduling is BullMQ's (scheduler.ts).
 */
export class MaintenanceJobs {
  constructor(
    private readonly db: WorkerDb,
    private readonly logger: WorkerLogger,
    private readonly env: Pick<
      WorkerEnv,
      'guestSessionRetentionDays' | 'outboxRetentionHours' | 'outboxAlertSeconds'
    >,
  ) {}

  run(name: JobName): Promise<JobResult> {
    switch (name) {
      case 'escalate':
        return this.escalate();
      case 'cleanup':
        return this.cleanup();
      case 'reconcile':
        return this.reconcile();
      case 'analytics':
        return this.analytics();
    }
  }

  /** Orders nobody acknowledged in time: one `order.escalated` event each, once. */
  async escalate(): Promise<JobResult> {
    let escalated = 0;
    for (;;) {
      const batch = await this.db.escalate(ESCALATION_BATCH);
      escalated += batch.length;
      for (const escalation of batch) {
        // A metric as a structured log line (no business data: ids only).
        this.logger.warn(
          {
            metric: 'order_unacknowledged_escalated',
            orderId: escalation.orderId,
            venueId: escalation.venueId,
          },
          'order not acknowledged in time: escalated',
        );
      }
      if (batch.length < ESCALATION_BATCH) break;
    }
    return { escalated };
  }

  /** Retention: guest sessions, idempotency keys, published outbox events, expired auth data. */
  async cleanup(): Promise<JobResult> {
    let deletedSessions = 0;
    let anonymisedSessions = 0;
    let idempotencyKeys = 0;
    let outboxEvents = 0;
    for (let round = 0; round < MAX_CLEANUP_ROUNDS; round += 1) {
      const sessions = await this.db.cleanupGuestSessions(
        this.env.guestSessionRetentionDays,
        CLEANUP_BATCH,
      );
      const keys = await this.db.cleanupIdempotencyKeys(CLEANUP_BATCH);
      const events = await this.db.cleanupOutbox(this.env.outboxRetentionHours, CLEANUP_BATCH);
      deletedSessions += sessions.deleted;
      anonymisedSessions += sessions.anonymised;
      idempotencyKeys += keys;
      outboxEvents += events;
      const busy = [sessions.deleted, sessions.anonymised, keys, events].some(
        (count) => count >= CLEANUP_BATCH,
      );
      if (!busy) break;
    }
    const auth = await this.db.cleanupAuth();
    const result = {
      deletedSessions,
      anonymisedSessions,
      idempotencyKeys,
      outboxEvents,
      authSessions: auth.sessions,
      resetTokens: auth.resetTokens,
    };
    this.logger.info({ metric: 'retention_cleanup', ...result }, 'retention cleanup done');
    return result;
  }

  /**
   * Analytics: aggregates the business days whose orders changed. Never on
   * the order path; a day changed during its computation is simply computed
   * again on the next run.
   */
  async analytics(): Promise<JobResult> {
    let days = 0;
    let more = false;
    for (let round = 0; round < MAX_ANALYTICS_ROUNDS; round += 1) {
      const done = await this.db.analyticsRollup(ANALYTICS_BATCH);
      days += done;
      more = done >= ANALYTICS_BATCH;
      if (!more) break;
    }
    if (days > 0) this.logger.info({ metric: 'analytics_rollup', days }, 'analytics updated');
    return { days, more };
  }

  /**
   * Reconciler: is the relay keeping up? An old pending event means realtime
   * delivery is stalled (Redis down, relay crashed). Clients still see every
   * change through catch-up and polling; this raises the alarm.
   */
  async reconcile(): Promise<JobResult> {
    const backlog = await this.db.backlog();
    const stalled = backlog.oldestAgeSeconds > this.env.outboxAlertSeconds;
    const line = {
      metric: 'outbox_backlog',
      unpublished: backlog.unpublished,
      oldest_age_seconds: Math.round(backlog.oldestAgeSeconds),
    };
    if (stalled)
      this.logger.error({ ...line, alert: 'outbox_stalled' }, 'realtime delivery is behind');
    else this.logger.info(line, 'outbox backlog');
    return { unpublished: backlog.unpublished, stalled };
  }
}
