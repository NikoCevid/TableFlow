import type { WorkerEnv } from '@tableflow/config';
import type { WorkerDb } from './db.ts';
import type { WorkerLogger } from './logger.ts';
import type { WorkerMetrics } from './metrics.ts';

/** Rows per cleanup call: small enough for short transactions, looped until done. */
const CLEANUP_BATCH = 5000;
/** Upper bound of loops per cleanup run, so one run cannot go on forever. */
const MAX_CLEANUP_ROUNDS = 200;
const ESCALATION_BATCH = 500;
/** Orders per note redaction call (A-201 part 4): one short transaction each. */
export const NOTE_REDACTION_BATCH = 500;
/** Upper bound of calls per run; what is left waits for the next hour. */
const MAX_NOTE_REDACTION_ROUNDS = 200;
/** Upper bound of days per run (one short transaction each); the rest waits for the next run. */
const MAX_ANALYTICS_DAYS = 2000;
/** Failures in a row after which a run stops (only failing days are left). */
const MAX_FAILED_IN_A_ROW = 5;

export type JobName = 'escalate' | 'cleanup' | 'reconcile' | 'analytics' | 'redactNotes';

export const JOB_NAMES: readonly JobName[] = [
  'escalate',
  'cleanup',
  'reconcile',
  'analytics',
  'redactNotes',
];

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
      | 'guestSessionRetentionDays'
      | 'outboxRetentionHours'
      | 'outboxAlertSeconds'
      | 'orderNoteRetentionDays'
    >,
    private readonly metrics?: Pick<WorkerMetrics, 'notesRedacted'>,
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
      case 'redactNotes':
        return this.redactNotes();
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

  /**
   * Retention: guest sessions, idempotency keys, published outbox events,
   * security notifications (30 days after the event, A-204), expired auth data.
   */
  async cleanup(): Promise<JobResult> {
    let deletedSessions = 0;
    let anonymisedSessions = 0;
    let idempotencyKeys = 0;
    let outboxEvents = 0;
    let securityNotifications = 0;
    for (let round = 0; round < MAX_CLEANUP_ROUNDS; round += 1) {
      const sessions = await this.db.cleanupGuestSessions(
        this.env.guestSessionRetentionDays,
        CLEANUP_BATCH,
      );
      const keys = await this.db.cleanupIdempotencyKeys(CLEANUP_BATCH);
      const events = await this.db.cleanupOutbox(this.env.outboxRetentionHours, CLEANUP_BATCH);
      const notices = await this.db.cleanupSecurityNotifications(CLEANUP_BATCH);
      deletedSessions += sessions.deleted;
      anonymisedSessions += sessions.anonymised;
      idempotencyKeys += keys;
      outboxEvents += events;
      securityNotifications += notices;
      const busy = [sessions.deleted, sessions.anonymised, keys, events, notices].some(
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
      securityNotifications,
      authSessions: auth.sessions,
      resetTokens: auth.resetTokens,
    };
    this.logger.info({ metric: 'retention_cleanup', ...result }, 'retention cleanup done');
    return result;
  }

  /**
   * Note retention (A-201 part 4): removes every note of the orders created
   * more than ORDER_NOTE_RETENTION_DAYS ago, in batches, oldest first.
   * Idempotent: a redacted order is never found again, and two runs at once
   * skip each other's orders (SKIP LOCKED). Logs and counts numbers, never a
   * note (the database function writes one audit entry per venue and call).
   */
  async redactNotes(): Promise<JobResult> {
    let orders = 0;
    let notes = 0;
    let more = false;
    for (let round = 0; round < MAX_NOTE_REDACTION_ROUNDS; round += 1) {
      const venues = await this.db.redactOrderNotes(
        this.env.orderNoteRetentionDays,
        NOTE_REDACTION_BATCH,
      );
      const batchOrders = venues.reduce((sum, venue) => sum + venue.orders, 0);
      orders += batchOrders;
      notes += venues.reduce((sum, venue) => sum + venue.notes, 0);
      more = batchOrders >= NOTE_REDACTION_BATCH;
      if (!more) break;
    }
    if (notes > 0) this.metrics?.notesRedacted.inc(notes);
    const result = { orders, notes, more };
    if (more) {
      this.logger.warn(
        { metric: 'order_notes_redacted', ...result, alert: 'order_notes_backlog' },
        'note retention: more orders are waiting than one run removes',
      );
    } else {
      this.logger.info({ metric: 'order_notes_redacted', ...result }, 'note retention done');
    }
    return result;
  }

  /**
   * Analytics: aggregates the business days whose orders changed. Never on
   * the order path; a day changed during its computation is simply computed
   * again on the next run.
   */
  async analytics(): Promise<JobResult> {
    let days = 0;
    let failed = 0;
    let failedInARow = 0;
    let more = true;
    for (let call = 0; call < MAX_ANALYTICS_DAYS; call += 1) {
      const outcome = await this.db.analyticsRollupDay();
      if (outcome === 'none' || outcome === 'busy') {
        // All done, or another worker instance is on it.
        more = false;
        break;
      }
      if (outcome === 'computed') {
        days += 1;
        failedInARow = 0;
        continue;
      }
      // A failing day moves to the back of the queue. Failures in a row mean
      // only failing days are left: stop, and try them again next run.
      failed += 1;
      failedInARow += 1;
      if (failedInARow >= MAX_FAILED_IN_A_ROW) break;
    }
    if (failed > 0) {
      this.logger.error(
        { metric: 'analytics_rollup_failed', failed, alert: 'analytics_day_failed' },
        'analytics: a business day could not be computed',
      );
    }
    if (days > 0) this.logger.info({ metric: 'analytics_rollup', days }, 'analytics updated');
    return { days, failed, more };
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
