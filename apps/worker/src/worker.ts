import type { Server } from 'node:http';
import type { WorkerEnv } from '@tableflow/config';
import {
  type ErrorReporter,
  SentryErrorReporter,
  noopErrorReporter,
} from '@tableflow/shared/error-reporting';
import { Redis } from 'ioredis';
import { WorkerDb } from './db.ts';
import { startHealthServer } from './health.ts';
import { MaintenanceJobs } from './jobs.ts';
import { WorkerMetrics } from './metrics.ts';
import type { WorkerLogger } from './logger.ts';
import { RealtimePublisher } from './publisher.ts';
import { OutboxRelay } from './relay.ts';
import { MaintenanceScheduler, scheduleOf } from './scheduler.ts';

export interface WorkerProcess {
  readonly db: WorkerDb;
  readonly relay: OutboxRelay;
  readonly jobs: MaintenanceJobs;
  readonly scheduler: MaintenanceScheduler;
  readonly metrics: WorkerMetrics;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface WorkerOptions {
  /** BullMQ queue name (tests use their own). */
  readonly queueName?: string;
  /** Replaces the reporter derived from SENTRY_DSN (tests). */
  readonly errorReporter?: ErrorReporter;
}

/** Wires the worker: database (worker role), Redis, relay, scheduled jobs, health endpoint. */
export function createWorkerProcess(
  env: WorkerEnv,
  logger: WorkerLogger,
  options: WorkerOptions = {},
): WorkerProcess {
  const db = new WorkerDb(env.databaseUrl);
  const errors =
    options.errorReporter ??
    (env.sentryDsn === undefined
      ? noopErrorReporter
      : new SentryErrorReporter({
          dsn: env.sentryDsn,
          service: 'tableflow-worker',
          environment: env.appEnv,
          onDropped: (reason) => {
            logger.warn({ reason }, 'error report not delivered');
          },
        }));

  // Publishing: fail fast instead of queueing while Redis is away, so the
  // relay knows and leaves the events pending.
  const publishing = new Redis(env.redisUrl, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout: 2000,
  });
  // BullMQ requires maxRetriesPerRequest: null on its connection.
  const scheduling = new Redis(env.redisUrl, { maxRetriesPerRequest: null });
  for (const client of [publishing, scheduling]) {
    client.on('error', (error: Error) => {
      logger.warn({ err: error }, 'redis connection error');
    });
  }

  // The queue exists once the scheduler does; the metrics read it when scraped.
  const queue: { current?: MaintenanceScheduler } = {};
  const metrics = new WorkerMetrics(db, () => queue.current?.maintenanceQueue);
  const relay = new OutboxRelay(db, new RealtimePublisher(publishing), logger, {
    metrics,
    errors,
    batch: env.relayBatch,
    perVenue: env.relayPerVenue,
    idleMs: env.relayIntervalMs,
  });
  const jobs = new MaintenanceJobs(db, logger, env, metrics);
  const maintenance = new MaintenanceScheduler(
    scheduling,
    jobs,
    logger,
    scheduleOf(env),
    options.queueName,
    metrics,
    errors,
  );
  queue.current = maintenance;
  let health: Server | undefined;

  return {
    db,
    relay,
    jobs,
    scheduler: maintenance,
    metrics,
    async start() {
      await maintenance.start();
      relay.start();
      if (env.healthPort > 0) {
        health = await startHealthServer(
          env.healthPort,
          {
            postgres: () => db.ping(),
            redis: async () => {
              await publishing.ping();
            },
          },
          metrics.registry,
        );
      }
      logger.info('worker started');
    },
    async stop() {
      await relay.stop();
      await maintenance.stop();
      await new Promise<void>((resolve) => {
        if (health === undefined) resolve();
        else
          health.close(() => {
            resolve();
          });
      });
      publishing.disconnect();
      scheduling.disconnect();
      await errors.flush();
      await db.close();
      logger.info('worker stopped');
    },
  };
}
