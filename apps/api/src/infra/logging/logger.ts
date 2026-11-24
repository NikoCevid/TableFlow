import type { LogLevel } from '@tableflow/config';
import { type DestinationStream, type Logger, pino } from 'pino';

export type AppLogger = Logger;

/**
 * Paths that must never reach a log line, whatever object is logged. The
 * request logger does not log headers or bodies at all; this is the second
 * line of defence for ad-hoc `logger.info({ ... })` calls.
 */
export const REDACTED_PATHS = [
  'password',
  'newPassword',
  'currentPassword',
  'passwordHash',
  'password_hash',
  'token',
  'tokenHash',
  'secret',
  'secretEncrypted',
  'code',
  'recoveryCode',
  'recoveryCodes',
  'cookie',
  'authorization',
  'otpauthUri',
  // A guest's notes can name an allergy (A-201 part 4).
  'guestNote',
  'note',
  '*.guestNote',
  '*.note',
  'items[*].note',
  '*.items[*].note',
  '*.password',
  '*.newPassword',
  '*.currentPassword',
  '*.passwordHash',
  '*.password_hash',
  '*.token',
  '*.tokenHash',
  '*.secret',
  '*.secretEncrypted',
  '*.code',
  '*.recoveryCode',
  '*.recoveryCodes',
  '*.cookie',
  '*.authorization',
  '*.otpauthUri',
  'req.headers.cookie',
  'req.headers.authorization',
  'headers.cookie',
  'headers.authorization',
  'headers["set-cookie"]',
  'res.headers["set-cookie"]',
  'env.ipHashSecret',
  'env.idempotencyHashSecret',
  'env.mfaEncryptionKey',
  'env.databaseUrl',
  'env.databaseMigrationUrl',
  'env.redisUrl',
  'env.mfaPreviousEncryptionKeys',
  'env.smtp.password',
  'env.s3.secretAccessKey',
  'env.sentryDsn',
] as const;

export function createLogger(level: LogLevel, destination?: DestinationStream): AppLogger {
  return pino(
    {
      level,
      base: { service: 'api' },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: [...REDACTED_PATHS], censor: '[REDACTED]' },
      formatters: { level: (label) => ({ level: label }) },
    },
    destination,
  );
}
