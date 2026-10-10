import type { Server } from 'node:http';
import type { WorkerEnv } from '@tableflow/config';
import { Redis } from 'ioredis';
import { WorkerDb } from './db.ts';
import { startHealthServer } from './health.ts';
import { MaintenanceJobs } from './jobs.ts';
import type { WorkerLogger } from './logger.ts';
import { RealtimePublisher } from './publisher.ts';
import { OutboxRelay } from './relay.ts';
import { MaintenanceScheduler, scheduleOf } from './scheduler.ts';

export interface WorkerProcess {
  readonly db: WorkerDb;
  readonly relay: OutboxRelay;
  readonly jobs: MaintenanceJobs;
  readonly scheduler: MaintenanceScheduler;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface WorkerOptions {
  /** Clock (tests). */
  readonly now?: () => Date;
  /** BullMQ queue name (tests use their own). */
  readonly queueName?: string;
}

/** Wires the worker: database (worker role), Redis, relay, scheduled jobs, health endpoint. */
export function createWorkerProcess(
  env: WorkerEnv,
  logger: WorkerLogger,
  options: WorkerOptions = {},
): WorkerProcess {
  const now = options.now ?? (() => new Date());
  const db = new WorkerDb(env.databaseUrl);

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

  const relay = new OutboxRelay(
    db,
    new RealtimePublisher(publishing),
    logger,
    { batch: env.relayBatch, perVenue: env.relayPerVenue, idleMs: env.relayIntervalMs },
    now,
  );
  const jobs = new MaintenanceJobs(db, logger, env, now);
  const scheduler = new MaintenanceScheduler(
    scheduling,
    jobs,
    logger,
    scheduleOf(env),
    options.queueName,
  );
  let health: Server | undefined;

  return {
    db,
    relay,
    jobs,
    scheduler,
    async start() {
      await scheduler.start();
      relay.start();
      if (env.healthPort > 0) {
        health = await startHealthServer(env.healthPort, {
          postgres: () => db.ping(),
          redis: async () => {
            await publishing.ping();
          },
        });
      }
      logger.info('worker started');
    },
    async stop() {
      await relay.stop();
      await scheduler.stop();
      await new Promise<void>((resolve) => {
        if (health === undefined) resolve();
        else
          health.close(() => {
            resolve();
          });
      });
      publishing.disconnect();
      scheduling.disconnect();
      await db.close();
      logger.info('worker stopped');
    },
  };
}
