import { Writable } from 'node:stream';
import type { WorkerEnv } from '@tableflow/config';
import { Redis } from 'ioredis';
import { type WorkerLogger, createWorkerLogger } from '../../src/logger.ts';

export const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
/** A port where no Redis listens: "Redis is down". */
export const DEAD_REDIS_URL = 'redis://127.0.0.1:6399';

/** A Redis client for tests, or undefined when no Redis is reachable (tests then skip). */
export async function redisOrUndefined(url = REDIS_URL): Promise<Redis | undefined> {
  const client = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.ping();
    return client;
  } catch {
    client.disconnect();
    return undefined;
  }
}

/** A Redis client as the worker's relay uses it (no offline queue). */
export function publishingRedis(url: string): Redis {
  const client = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 500,
    commandTimeout: 1000,
    retryStrategy: () => 200,
  });
  client.on('error', () => undefined);
  return client;
}

export interface CapturedLogger {
  readonly logger: WorkerLogger;
  readonly lines: Record<string, unknown>[];
}

/** A logger whose lines the test can read. */
export function capturedLogger(): CapturedLogger {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim() !== '') lines.push(JSON.parse(line) as Record<string, unknown>);
      }
      callback();
    },
  });
  return { logger: createWorkerLogger('debug', stream), lines };
}

export function workerEnv(databaseUrl: string, overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    appEnv: 'test',
    databaseUrl,
    redisUrl: REDIS_URL,
    logLevel: 'silent',
    sentryDsn: undefined,
    healthPort: 0,
    relayIntervalMs: 50,
    relayBatch: 200,
    relayPerVenue: 50,
    orderNoteRetentionDays: 30,
    escalationIntervalSeconds: 1,
    cleanupIntervalMinutes: 60,
    analyticsIntervalSeconds: 60,
    outboxAlertSeconds: 30,
    guestSessionRetentionDays: 30,
    outboxRetentionHours: 72,
    ...overrides,
  };
}

export async function eventually(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  what = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
