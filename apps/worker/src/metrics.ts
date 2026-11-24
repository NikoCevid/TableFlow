import type { Queue } from 'bullmq';
import { Counter, Gauge, Registry, collectDefaultMetrics } from '@prometheus-io/client';
import type { WorkerDb } from './db.ts';

/**
 * Prometheus metrics of the worker (phase 13, A-173), served at /metrics on
 * the health port (internal only). The database numbers are read when the
 * endpoint is scraped, through the worker role's functions (counts only).
 */
export class WorkerMetrics {
  readonly registry = new Registry();

  readonly published = new Counter({
    name: 'tableflow_outbox_published_total',
    help: 'Outbox events published to realtime clients',
    registers: [this.registry],
  });

  readonly relayFailures = new Counter({
    name: 'tableflow_outbox_relay_failures_total',
    help: 'Relay batches that failed (events stay pending and are retried)',
    registers: [this.registry],
  });

  readonly jobFailures = new Counter({
    name: 'tableflow_job_failures_total',
    help: 'Maintenance job attempts that failed, by job and whether retries are exhausted',
    labelNames: ['job', 'exhausted'] as const,
    registers: [this.registry],
  });

  /** A-201 part 4: notes removed by the retention job (counts only, never text). */
  readonly notesRedacted = new Counter({
    name: 'tableflow_order_notes_redacted_total',
    help: 'Order notes removed by the retention job (the order note and each line note count one)',
    registers: [this.registry],
  });

  readonly jobFailuresInARow = new Gauge({
    name: 'tableflow_job_failures_in_a_row',
    help: 'Failed attempts in a row of a maintenance job (0 after a success)',
    labelNames: ['job'] as const,
    registers: [this.registry],
  });

  constructor(db: WorkerDb, queue: () => Queue | undefined) {
    collectDefaultMetrics({ register: this.registry, prefix: 'tableflow_worker_' });

    // One read of the database and the queue per scrape, shared by every gauge
    // below (prom-client asks each gauge to collect, in parallel).
    let pending: { at: number; value: Promise<Snapshot> } | undefined;
    const snapshot = (): Promise<Snapshot> => {
      const now = Date.now();
      if (pending === undefined || now - pending.at > 1000) {
        pending = { at: now, value: read(db, queue) };
      }
      return pending.value;
    };
    const gauge = (
      name: string,
      help: string,
      pick: (data: Snapshot) => number | undefined,
    ): void => {
      new Gauge({
        name,
        help,
        registers: [this.registry],
        async collect(this: Gauge) {
          const picked = pick(await snapshot());
          if (picked !== undefined) this.set(picked);
        },
      });
    };
    gauge('tableflow_outbox_pending', 'Outbox events not yet published', (d) => d.db?.unpublished);
    gauge(
      'tableflow_outbox_oldest_age_seconds',
      'Age of the oldest unpublished outbox event (0 when none)',
      (d) => d.db?.oldestAgeSeconds,
    );
    gauge(
      'tableflow_orders_unacknowledged_overdue',
      'Orders nobody has accepted beyond their venue alarm threshold',
      (d) => d.db?.unacknowledgedOverdue,
    );
    gauge(
      'tableflow_orders_unacknowledged_oldest_age_seconds',
      'Age of the oldest order nobody has accepted yet (0 when none)',
      (d) => d.db?.unacknowledgedOldestAgeSeconds,
    );
    gauge(
      'tableflow_analytics_days_pending',
      'Business days waiting to be aggregated',
      (d) => d.db?.analyticsDaysPending,
    );
    gauge(
      'tableflow_venues_ordering_paused',
      'Active venues with QR ordering switched off',
      (d) => d.db?.venuesOrderingPaused,
    );
    new Gauge({
      name: 'tableflow_worker_dependency_up',
      help: 'Whether the last scrape could read the dependency (1) or not (0)',
      labelNames: ['dependency'] as const,
      registers: [this.registry],
      async collect(this: Gauge<'dependency'>) {
        const data = await snapshot();
        this.set({ dependency: 'postgres' }, data.db === undefined ? 0 : 1);
        this.set({ dependency: 'redis' }, data.jobs === undefined ? 0 : 1);
      },
    });
    new Gauge({
      name: 'tableflow_queue_jobs',
      help: 'Maintenance queue jobs by state (failed = dead letters)',
      labelNames: ['state'] as const,
      registers: [this.registry],
      async collect(this: Gauge<'state'>) {
        const { jobs } = await snapshot();
        for (const [state, count] of Object.entries(jobs ?? {})) this.set({ state }, count);
      },
    });
  }
}

interface Snapshot {
  readonly db:
    | {
        readonly unpublished: number;
        readonly oldestAgeSeconds: number;
        readonly unacknowledgedOverdue: number;
        readonly unacknowledgedOldestAgeSeconds: number;
        readonly analyticsDaysPending: number;
        readonly venuesOrderingPaused: number;
      }
    | undefined;
  /** Undefined when the queue is not running or Redis cannot be reached. */
  readonly jobs: Readonly<Record<string, number>> | undefined;
}

async function read(db: WorkerDb, queue: () => Queue | undefined): Promise<Snapshot> {
  const [database, jobs] = await Promise.all([
    Promise.all([db.backlog(), db.operationalStats()]).then(
      ([backlog, stats]) => ({ ...backlog, ...stats }),
      () => undefined,
    ),
    (async () => {
      const current = queue();
      if (current === undefined) return undefined;
      try {
        return await current.getJobCounts('waiting', 'active', 'delayed', 'failed');
      } catch {
        return undefined;
      }
    })(),
  ]);
  return { db: database, jobs };
}
