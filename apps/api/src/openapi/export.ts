import { loadEnv } from '@tableflow/config';
import { createPrismaClient } from '@tableflow/database';
import { createApp } from '../app.factory.ts';
import { systemClock } from '../common/clock.ts';
import { createLogger } from '../infra/logging/logger.ts';
import { MemoryRateLimiter } from '../infra/rate-limit/memory-rate-limiter.ts';
import { buildOpenApiDocument } from './document.ts';

/**
 * Builds the OpenAPI document from the real application without any running
 * service: the database client is created but never connects, Redis is off.
 * The web app's API client is generated from this document
 * (packages/api-client/openapi.json; `pnpm api-client:generate`).
 */
export async function exportOpenApiJson(): Promise<string> {
  const env = loadEnv({
    APP_ENV: 'test',
    DATABASE_URL: 'postgresql://openapi:openapi@127.0.0.1:1/openapi',
    REDIS_URL: 'redis://127.0.0.1:1',
    WEB_ORIGIN: 'http://localhost:3000',
    LOG_LEVEL: 'silent',
    IP_HASH_SECRET: 'openapi-export-only-not-a-secret-000000000000',
    MFA_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
    EMAIL_PROVIDER: 'memory',
    STORAGE_PROVIDER: 'memory',
  });
  const prisma = createPrismaClient({ connectionString: env.databaseUrl });
  const app = await createApp({
    env,
    prisma,
    redis: null,
    rateLimiter: new MemoryRateLimiter(systemClock),
    logger: createLogger('silent'),
  });
  try {
    return `${JSON.stringify(buildOpenApiDocument(app), null, 2)}\n`;
  } finally {
    await app.close();
    await prisma.$disconnect();
  }
}
