import type { LogLevel } from '@tableflow/config';
import { type DestinationStream, type Logger, pino } from 'pino';

export type WorkerLogger = Logger;

/**
 * The worker handles no credentials of users. Connection strings are the only
 * secrets it holds; they are never logged, and redacted if ever passed in.
 */
const REDACTED_PATHS = [
  'databaseUrl',
  'redisUrl',
  'env.databaseUrl',
  'env.redisUrl',
  'sentryDsn',
  'env.sentryDsn',
  'connectionString',
  '*.connectionString',
  'password',
  '*.password',
] as const;

export function createWorkerLogger(level: LogLevel, destination?: DestinationStream): WorkerLogger {
  return pino(
    {
      level,
      base: { service: 'worker' },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: [...REDACTED_PATHS], censor: '[REDACTED]' },
      formatters: { level: (label) => ({ level: label }) },
    },
    destination,
  );
}
