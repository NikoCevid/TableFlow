import type { WorkerEnv } from '@tableflow/config';
import type { ErrorReporter } from '@tableflow/shared/error-reporting';
import { type Job, Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { JOB_NAMES, type JobName, type JobResult, type MaintenanceJobs } from './jobs.ts';
import type { WorkerLogger } from './logger.ts';
import type { WorkerMetrics } from './metrics.ts';

export const MAINTENANCE_QUEUE = 'tableflow-maintenance';

/** Retries of a failed run; after the last one the job stays in the failed set (dead letters). */
const ATTEMPTS = 3;

/** Failed attempts in a row (across runs) after which a job raises an alarm. */
export const FAILING_ALARM_AFTER = 3;

/** How often the notes of old orders are removed (A-201 part 4): every hour. */
export const NOTE_REDACTION_INTERVAL_MS = 3_600_000;

/** Jobs an older version scheduled and this one no longer runs. */
export const RETIRED_JOB_NAMES: readonly string[] = ['escalate'];

export function scheduleOf(
  env: Pick<WorkerEnv, 'cleanupIntervalMinutes' | 'analyticsIntervalSeconds'>,
): Readonly<Record<JobName, number>> {
  return {
    cleanup: env.cleanupIntervalMinutes * 60_000,
    reconcile: 60_000,
    analytics: env.analyticsIntervalSeconds * 1000,
    redactNotes: NOTE_REDACTION_INTERVAL_MS,
  };
}

function isJobName(name: string): name is JobName {
  return (JOB_NAMES as readonly string[]).includes(name);
}

/**
 * BullMQ scheduling of the maintenance jobs.
 *
 * - One job scheduler per job, upserted on start with a fixed id: every worker
 *   instance declares the same schedules, and BullMQ runs each tick once
 *   across all of them (deterministic job ids per tick).
 * - Retries with exponential backoff; a run that exhausted its retries stays
 *   in the failed set (the dead-letter set) and raises an alarm in the log.
 * - Redis is not a source of truth: losing it loses only schedules, which are
 *   upserted again on the next start. The jobs read everything from the
 *   database.
 */
export class MaintenanceScheduler {
  private readonly queue: Queue;
  private worker: Worker | undefined;
  /** Failed attempts in a row, per job; a success resets it. */
  private readonly failuresInARow = new Map<JobName, number>();

  constructor(
    private readonly connection: Redis,
    private readonly jobs: MaintenanceJobs,
    private readonly logger: WorkerLogger,
    private readonly intervals: Readonly<Record<JobName, number>>,
    private readonly queueName = MAINTENANCE_QUEUE,
    private readonly metrics?: Pick<WorkerMetrics, 'jobFailures' | 'jobFailuresInARow'>,
    private readonly errors?: ErrorReporter,
  ) {
    this.queue = new Queue(queueName, { connection });
    this.queue.on('error', (error: Error) => {
      this.logger.warn({ err: error }, 'maintenance queue connection error');
    });
  }

  async start(): Promise<void> {
    // Jobs that no longer exist: their schedules, left in Redis by an older
    // version, are removed (A-213: `escalate`).
    for (const retired of RETIRED_JOB_NAMES) await this.queue.removeJobScheduler(retired);
    for (const name of JOB_NAMES) {
      await this.queue.upsertJobScheduler(
        name,
        { every: this.intervals[name] },
        {
          name,
          opts: {
            attempts: ATTEMPTS,
            backoff: { type: 'exponential', delay: 1000 },
            removeOnComplete: { count: 100 },
            removeOnFail: { count: 1000 },
          },
        },
      );
    }
    const worker = new Worker(
      this.queueName,
      async (job: Job): Promise<JobResult> => {
        if (!isJobName(job.name)) throw new Error(`unknown maintenance job: ${job.name}`);
        return this.jobs.run(job.name);
      },
      // One job at a time per instance: the jobs are short and must not pile up.
      { connection: this.connection, concurrency: 1 },
    );
    worker.on('completed', (job) => {
      if (isJobName(job.name)) this.recordOutcome(job.name, true);
    });
    worker.on('failed', (job, error) => {
      const exhausted = job !== undefined && job.attemptsMade >= (job.opts.attempts ?? 1);
      if (job !== undefined && isJobName(job.name)) this.recordOutcome(job.name, false, error);
      this.metrics?.jobFailures.inc({ job: job?.name ?? 'unknown', exhausted: String(exhausted) });
      this.logger.error(
        {
          err: error,
          job: job?.name,
          attempt: job?.attemptsMade,
          ...(exhausted ? { alert: 'maintenance_job_dead_letter' } : {}),
        },
        exhausted
          ? 'maintenance job failed for good (kept in the failed set)'
          : 'maintenance job failed; retrying',
      );
      // Retries are expected; a dead letter is not.
      if (exhausted) this.errors?.report(error, { kind: 'job_dead_letter', job: job.name });
    });
    worker.on('error', (error: Error) => {
      this.logger.warn({ err: error }, 'maintenance worker connection error');
    });
    this.worker = worker;
  }

  /**
   * Counts failed attempts in a row per job. At FAILING_ALARM_AFTER the alarm
   * goes off once (a log line with `alert`, the error tracker, and the gauge
   * tableflow_job_failures_in_a_row that an alert rule watches); a success
   * resets it. The retries of one run and the next runs count alike: three
   * failures in a row are three failures in a row.
   */
  recordOutcome(name: JobName, succeeded: boolean, error?: unknown): void {
    const count = succeeded ? 0 : (this.failuresInARow.get(name) ?? 0) + 1;
    this.failuresInARow.set(name, count);
    this.metrics?.jobFailuresInARow.set({ job: name }, count);
    if (count === FAILING_ALARM_AFTER) {
      this.logger.error(
        { err: error, job: name, failures_in_a_row: count, alert: 'maintenance_job_failing' },
        'maintenance job failed several times in a row',
      );
      this.errors?.report(error, { kind: 'job_failing', job: name });
    }
  }

  /** Waits for the job in progress, then stops. */
  async stop(): Promise<void> {
    await this.worker?.close();
    await this.queue.close();
  }

  /** For health checks and tests. */
  get maintenanceQueue(): Queue {
    return this.queue;
  }
}
