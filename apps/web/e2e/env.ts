import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The environment of the end-to-end run: its own database, Redis database and
 * ports, so it never touches the development data. Connection settings come
 * from the root .env (or the CI environment) and only the database name is
 * replaced.
 */
const root = fileURLToPath(new URL('../../../', import.meta.url));
for (const file of ['.env', '.env.example']) {
  if (existsSync(`${root}${file}`)) process.loadEnvFile(`${root}${file}`);
}

export const E2E_DATABASE = 'tableflow_e2e';
export const PORTS = { web: 3100, api: 3101, worker: 3102 } as const;
export const WEB_ORIGIN = `http://localhost:${String(PORTS.web)}`;
export const API_ORIGIN = `http://localhost:${String(PORTS.api)}`;
export const API = `${API_ORIGIN}/api/v1`;
export const REPOSITORY_ROOT = root;

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

/** The same server and credentials, another database. */
export function onE2eDatabase(url: string, database = E2E_DATABASE): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

function onRedisDatabase(url: string, index: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${String(index)}`;
  return parsed.toString();
}

/** Every process of the run gets exactly this environment (plus PATH etc.). */
export function e2eEnv() {
  return {
    APP_ENV: 'development',
    DATABASE_URL: onE2eDatabase(required('DATABASE_URL')),
    DATABASE_MIGRATION_URL: onE2eDatabase(required('DATABASE_MIGRATION_URL')),
    WORKER_DATABASE_URL: onE2eDatabase(required('WORKER_DATABASE_URL')),
    REDIS_URL: onRedisDatabase(required('REDIS_URL'), 5),
    API_PORT: String(PORTS.api),
    WORKER_HEALTH_PORT: String(PORTS.worker),
    WEB_ORIGIN,
    NEXT_PUBLIC_API_ORIGIN: API_ORIGIN,
    LOG_LEVEL: 'warn',
    IP_HASH_SECRET: required('IP_HASH_SECRET'),
    MFA_ENCRYPTION_KEY: required('MFA_ENCRYPTION_KEY'),
    MFA_ENFORCEMENT: 'true',
    TRUST_PROXY_HOPS: '0',
    EMAIL_PROVIDER: 'console',
    STORAGE_PROVIDER: 'local',
    STORAGE_LOCAL_DIR: '.data/e2e-storage',
    // Every test signs in and scans from the same address (the limits
    // themselves are tested by the API tests).
    RATE_LIMIT_OVERRIDES: JSON.stringify({
      loginPerIp: { limit: 1000, windowSeconds: 60 },
      loginPerEmail: { limit: 1000, windowSeconds: 60 },
      guestSessionCreatePerIp: { limit: 1000, windowSeconds: 60 },
    }),
    // TEST DATA of the legal pages (A-218), nobody's. One field is left empty on
    // purpose (the address): development starts without it and the page says so.
    LEGAL_OPERATOR_NAME: 'TEST Primjer d.o.o.',
    LEGAL_OPERATOR_OIB: '00000000001',
    LEGAL_PRIVACY_EMAIL: 'privatnost@primjer.test',
    ORDER_NOTE_RETENTION_DAYS: '21',
    WORKER_RELAY_INTERVAL_MS: '100',
    WORKER_ANALYTICS_INTERVAL_SECONDS: '10',
    NEXT_TELEMETRY_DISABLED: '1',
  } satisfies Record<string, string>;
}
