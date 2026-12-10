import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEV_ONLY,
  EnvValidationError,
  LEGAL_VARIABLES,
  loadBackupEnv,
  loadEnv,
  loadLegalEnv,
  loadToolingEnv,
  loadWorkerEnv,
} from './env.ts';

type Source = Record<string, string | undefined>;

const DEV: Source = {
  APP_ENV: 'development',
  DATABASE_URL: 'postgresql://tableflow_app:tableflow_app@localhost:5432/tableflow',
  DATABASE_MIGRATION_URL: 'postgresql://tableflow:tableflow@localhost:5432/tableflow',
  REDIS_URL: 'redis://localhost:6379',
  WEB_ORIGIN: 'http://localhost:3000',
  IP_HASH_SECRET: DEV_ONLY.ipHashSecret,
  MFA_ENCRYPTION_KEY: DEV_ONLY.mfaEncryptionKey,
};

const REAL_MFA_KEY = Buffer.alloc(32, 7).toString('base64');
const SENSITIVE_MARKER = 'S3cr3t-Value-That-Must-Never-Be-Printed';

const PROD: Source = {
  APP_ENV: 'production',
  DATABASE_URL: `postgresql://tf_runtime:${SENSITIVE_MARKER}@db.internal:5432/tableflow?sslmode=verify-full`,
  REDIS_URL: 'rediss://cache.internal:6379',
  WEB_ORIGIN: 'https://app.tableflow.example',
  IP_HASH_SECRET: 'x'.repeat(48),
  IDEMPOTENCY_HASH_SECRET: `${SENSITIVE_MARKER}-idempotency-key`,
  MFA_ENCRYPTION_KEY: REAL_MFA_KEY,
  EMAIL_PROVIDER: 'smtp',
  SMTP_HOST: 'smtp.mail.example',
  SMTP_USER: 'tableflow',
  SMTP_PASSWORD: SENSITIVE_MARKER,
  EMAIL_FROM: 'TableFlow <no-reply@tableflow.example>',
  // Production stores objects only in S3 (S3 below); staging may use a directory.
  STORAGE_PROVIDER: 'local',
  STORAGE_LOCAL_DIR: '/var/lib/tableflow/storage',
};
const STAGING: Source = { ...PROD, APP_ENV: 'staging' };
const S3: Source = {
  STORAGE_PROVIDER: 's3',
  STORAGE_LOCAL_DIR: undefined,
  S3_BUCKET: 'tableflow-media-eu',
  S3_REGION: 'eu-central-1',
  S3_ACCESS_KEY_ID: 'AKIAEXAMPLEEXAMPLE00',
  S3_SECRET_ACCESS_KEY: SENSITIVE_MARKER,
};

function issuesOf(source: Source): Record<string, string> {
  try {
    loadEnv(source);
  } catch (error) {
    expect(error).toBeInstanceOf(EnvValidationError);
    return Object.fromEntries(
      (error as EnvValidationError).issues.map((i) => [i.variable, i.message]),
    );
  }
  throw new Error('Expected loadEnv to throw');
}

describe('loadEnv() in development', () => {
  it('accepts the documented development environment and applies defaults', () => {
    const env = loadEnv(DEV);
    expect(env).toMatchObject({
      appEnv: 'development',
      apiPort: 3001,
      logLevel: 'info',
      mfaEnforcement: true,
      sessionIdleMinutes: 720,
      sessionAbsoluteHours: 168,
      trustProxyHops: 0,
      emailProvider: 'console',
      storageProvider: 'local',
      storageLocalDir: '.data/storage',
      s3: undefined,
      rateLimitOverrides: {},
      guestSessionsPerCodeMax: 60,
      guestSessionsPerCodeAndIpMax: 12,
      guestOpenOrdersPerSessionMax: 3,
      guestOpenOrdersPerTableMax: 10,
      cookieDomain: undefined,
      secureCookies: false,
    });
    expect(Object.isFrozen(env)).toBe(true);
  });

  it('defaults APP_ENV to development', () => {
    expect(loadEnv({ ...DEV, APP_ENV: undefined }).appEnv).toBe('development');
  });

  it('treats empty strings as unset', () => {
    const env = loadEnv({ ...DEV, COOKIE_DOMAIN: '', API_PORT: '  ' });
    expect(env.cookieDomain).toBeUndefined();
    expect(env.apiPort).toBe(3001);
  });

  it('allows MFA_ENFORCEMENT=false in development and test only', () => {
    expect(loadEnv({ ...DEV, MFA_ENFORCEMENT: 'false' }).mfaEnforcement).toBe(false);
    expect(loadEnv({ ...DEV, APP_ENV: 'test', MFA_ENFORCEMENT: 'false' }).mfaEnforcement).toBe(
      false,
    );
  });

  it('the memory email provider is allowed only in test', () => {
    expect(loadEnv({ ...DEV, APP_ENV: 'test', EMAIL_PROVIDER: 'memory' }).emailProvider).toBe(
      'memory',
    );
    expect(issuesOf({ ...DEV, EMAIL_PROVIDER: 'memory' })).toHaveProperty('EMAIL_PROVIDER');
  });

  it('.env.example is a valid development environment that production rejects', () => {
    const path = fileURLToPath(new URL('../../../.env.example', import.meta.url));
    const example: Source = {};
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
      if (match?.[1] !== undefined) example[match[1]] = match[2];
    }
    expect(loadEnv(example).appEnv).toBe('development');
    expect(example.IP_HASH_SECRET).toBe(DEV_ONLY.ipHashSecret);
    expect(example.MFA_ENCRYPTION_KEY).toBe(DEV_ONLY.mfaEncryptionKey);

    const rejected = issuesOf({ ...example, APP_ENV: 'production' });
    expect(Object.keys(rejected).sort()).toEqual([
      'DATABASE_MIGRATION_URL',
      'DATABASE_URL',
      'EMAIL_PROVIDER',
      'IDEMPOTENCY_HASH_SECRET',
      'IP_HASH_SECRET',
      'MFA_ENCRYPTION_KEY',
      'REDIS_URL',
      'STORAGE_LOCAL_DIR',
      'STORAGE_PROVIDER',
      'WEB_ORIGIN',
    ]);
  });

  it('the memory storage provider is allowed only in test', () => {
    expect(loadEnv({ ...DEV, APP_ENV: 'test', STORAGE_PROVIDER: 'memory' }).storageProvider).toBe(
      'memory',
    );
    expect(issuesOf({ ...DEV, STORAGE_PROVIDER: 'memory' })).toEqual({
      STORAGE_PROVIDER: 'the "memory" provider is only allowed when APP_ENV=test',
    });
    expect(issuesOf({ ...DEV, STORAGE_PROVIDER: 'gcs' })).toEqual({
      STORAGE_PROVIDER: 'must be one of: local, memory, s3',
    });
  });

  it('accepts rate limit overrides as JSON and guest session caps', () => {
    const env = loadEnv({
      ...DEV,
      RATE_LIMIT_OVERRIDES:
        '{"loginPerIp":{"limit":5,"windowSeconds":60},"guestReadPerIp":{"limit":1000000,"windowSeconds":86400}}',
      GUEST_SESSIONS_PER_CODE_MAX: '100',
      GUEST_SESSIONS_PER_CODE_AND_IP_MAX: '20',
    });
    expect(env.rateLimitOverrides).toEqual({
      loginPerIp: { limit: 5, windowSeconds: 60 },
      guestReadPerIp: { limit: 1_000_000, windowSeconds: 86_400 },
    });
    expect(Object.isFrozen(env.rateLimitOverrides)).toBe(true);
    expect(env).toMatchObject({ guestSessionsPerCodeMax: 100, guestSessionsPerCodeAndIpMax: 20 });
  });

  it.each([
    'not json',
    '[]',
    '"text"',
    'null',
    '{"loginPerIp":5}',
    '{"loginPerIp":{"limit":0,"windowSeconds":60}}',
    '{"loginPerIp":{"limit":5}}',
    '{"loginPerIp":{"limit":5,"windowSeconds":0}}',
    '{"loginPerIp":{"limit":5.5,"windowSeconds":60}}',
    '{"loginPerIp":{"limit":"5","windowSeconds":60}}',
    '{"loginPerIp":{"limit":5,"windowSeconds":86401}}',
    '{"loginPerIp":{"limit":5,"windowSeconds":60,"extra":1}}',
    '{"__proto__x y":{"limit":5,"windowSeconds":60}}',
  ])('rejects RATE_LIMIT_OVERRIDES=%s without echoing it', (value) => {
    const issues = issuesOf({ ...DEV, RATE_LIMIT_OVERRIDES: value });
    expect(Object.keys(issues)).toEqual(['RATE_LIMIT_OVERRIDES']);
    expect(issues.RATE_LIMIT_OVERRIDES).not.toContain(value);
  });

  it('the per-address guest session cap cannot exceed the per-code cap', () => {
    expect(
      issuesOf({
        ...DEV,
        GUEST_SESSIONS_PER_CODE_MAX: '10',
        GUEST_SESSIONS_PER_CODE_AND_IP_MAX: '11',
      }),
    ).toEqual({
      GUEST_SESSIONS_PER_CODE_AND_IP_MAX: 'must not exceed GUEST_SESSIONS_PER_CODE_MAX',
    });
    for (const value of ['0', '1001', 'many']) {
      expect(issuesOf({ ...DEV, GUEST_SESSIONS_PER_CODE_MAX: value })).toHaveProperty(
        'GUEST_SESSIONS_PER_CODE_MAX',
      );
    }
  });

  it('open-order caps for guests: configurable, the session cap within the table cap', () => {
    expect(
      loadEnv({
        ...DEV,
        GUEST_OPEN_ORDERS_PER_SESSION_MAX: '5',
        GUEST_OPEN_ORDERS_PER_TABLE_MAX: '40',
      }),
    ).toMatchObject({ guestOpenOrdersPerSessionMax: 5, guestOpenOrdersPerTableMax: 40 });
    expect(
      issuesOf({
        ...DEV,
        GUEST_OPEN_ORDERS_PER_SESSION_MAX: '11',
        GUEST_OPEN_ORDERS_PER_TABLE_MAX: '10',
      }),
    ).toEqual({
      GUEST_OPEN_ORDERS_PER_SESSION_MAX: 'must not exceed GUEST_OPEN_ORDERS_PER_TABLE_MAX',
    });
    for (const value of ['0', '51', 'x']) {
      expect(issuesOf({ ...DEV, GUEST_OPEN_ORDERS_PER_SESSION_MAX: value })).toHaveProperty(
        'GUEST_OPEN_ORDERS_PER_SESSION_MAX',
      );
    }
  });

  it('development may use a relative storage directory', () => {
    expect(loadEnv({ ...DEV, STORAGE_LOCAL_DIR: 'tmp/objects' }).storageLocalDir).toBe(
      'tmp/objects',
    );
  });
});

describe('loadEnv() validation', () => {
  it('reports every missing required variable at once', () => {
    expect(issuesOf({})).toEqual({
      DATABASE_URL: 'is required',
      REDIS_URL: 'is required',
      WEB_ORIGIN: 'is required',
      IP_HASH_SECRET: 'is required',
      MFA_ENCRYPTION_KEY: 'is required',
    });
  });

  it.each([
    ['DATABASE_URL', 'mysql://u:p@localhost/db'],
    ['DATABASE_URL', 'postgresql://localhost:5432/tableflow'],
    ['DATABASE_URL', 'postgresql://user:pw@localhost:5432'],
    ['DATABASE_URL', 'not a url'],
    ['REDIS_URL', 'http://localhost:6379'],
    ['WEB_ORIGIN', 'http://localhost:3000/'],
    ['WEB_ORIGIN', 'http://localhost:3000/app'],
    ['WEB_ORIGIN', 'localhost:3000'],
    ['WEB_ORIGIN', 'ftp://localhost'],
    ['API_PORT', '0'],
    ['API_PORT', '70000'],
    ['API_PORT', '3001.5'],
    ['API_PORT', 'abc'],
    ['LOG_LEVEL', 'verbose'],
    ['APP_ENV', 'prod'],
    ['IP_HASH_SECRET', 'too-short'],
    ['MFA_ENCRYPTION_KEY', 'not-base64'],
    ['MFA_ENCRYPTION_KEY', Buffer.alloc(16, 1).toString('base64')],
    ['MFA_ENCRYPTION_KEY', Buffer.alloc(33, 1).toString('base64')],
    ['MFA_ENCRYPTION_KEY', Buffer.alloc(32, 1).toString('base64url')],
    ['MFA_ENFORCEMENT', '1'],
    ['MFA_ENFORCEMENT', 'yes'],
    ['SESSION_IDLE_MINUTES', '1'],
    ['SESSION_ABSOLUTE_HOURS', '0'],
    ['TRUST_PROXY_HOPS', '-1'],
    ['TRUST_PROXY_HOPS', '11'],
    ['EMAIL_PROVIDER', 'sendmail'],
    ['SMTP_TLS', 'off'],
    ['SMTP_PORT', '0'],
    ['EMAIL_FROM', 'not an address'],
    ['EMAIL_FROM', 'Evil\r\nBcc: x@y.z <a@b.c>'],
    ['MFA_PREVIOUS_ENCRYPTION_KEYS', 'short'],
    ['METRICS_PORT', '70000'],
    ['SENTRY_DSN', 'http://key@sentry.example/1'],
    ['SENTRY_DSN', 'https://sentry.example/1'],
    ['COOKIE_DOMAIN', 'Not A Domain'],
    ['COOKIE_DOMAIN', 'https://example.com'],
  ])('rejects %s=%j', (variable, value) => {
    expect(issuesOf({ ...DEV, [variable]: value })).toHaveProperty(variable);
  });

  it('accepts a leading-dot cookie domain and custom numeric settings', () => {
    const env = loadEnv({
      ...DEV,
      COOKIE_DOMAIN: '.tableflow.example',
      API_PORT: '8080',
      TRUST_PROXY_HOPS: '2',
      SESSION_IDLE_MINUTES: '30',
      SESSION_ABSOLUTE_HOURS: '24',
      LOG_LEVEL: 'warn',
    });
    expect(env).toMatchObject({
      cookieDomain: '.tableflow.example',
      apiPort: 8080,
      trustProxyHops: 2,
      sessionIdleMinutes: 30,
      sessionAbsoluteHours: 24,
      logLevel: 'warn',
    });
  });

  it('the idle timeout cannot exceed the absolute limit', () => {
    expect(
      issuesOf({ ...DEV, SESSION_IDLE_MINUTES: '600', SESSION_ABSOLUTE_HOURS: '5' }),
    ).toHaveProperty('SESSION_IDLE_MINUTES');
  });

  it('the runtime connection must differ from the migration connection', () => {
    expect(issuesOf({ ...DEV, DATABASE_URL: DEV.DATABASE_MIGRATION_URL })).toHaveProperty(
      'DATABASE_URL',
    );
  });

  it('never includes a value in the error, only names and reasons', () => {
    const bad: Source = {
      ...DEV,
      DATABASE_URL: `mysql://admin:${SENSITIVE_MARKER}@host/db`,
      REDIS_URL: `http://:${SENSITIVE_MARKER}@host`,
      IP_HASH_SECRET: SENSITIVE_MARKER.slice(0, 10),
      MFA_ENCRYPTION_KEY: SENSITIVE_MARKER,
      LOG_LEVEL: SENSITIVE_MARKER,
      APP_ENV: SENSITIVE_MARKER,
      API_PORT: SENSITIVE_MARKER,
      COOKIE_DOMAIN: SENSITIVE_MARKER,
      EMAIL_PROVIDER: SENSITIVE_MARKER,
      MFA_ENFORCEMENT: SENSITIVE_MARKER,
    };
    let caught: unknown;
    try {
      loadEnv(bad);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EnvValidationError);
    const error = caught as EnvValidationError;
    expect(error.issues.length).toBeGreaterThanOrEqual(9);
    const everything = `${error.message}\n${error.stack ?? ''}\n${JSON.stringify(error.issues)}`;
    expect(everything).not.toContain(SENSITIVE_MARKER);
    expect(everything).not.toContain(SENSITIVE_MARKER.slice(0, 10));
  });
});

describe('IDEMPOTENCY_HASH_SECRET (A-203)', () => {
  it('development and test fall back to the public development key', () => {
    expect(loadEnv(DEV).idempotencyHashSecret).toBe(DEV_ONLY.idempotencyHashSecret);
    expect(loadEnv({ ...DEV, IDEMPOTENCY_HASH_SECRET: 'k'.repeat(32) }).idempotencyHashSecret).toBe(
      'k'.repeat(32),
    );
  });

  it('is required in staging and production, and never the development default', () => {
    for (const source of [PROD, STAGING]) {
      const { IDEMPOTENCY_HASH_SECRET: _omitted, ...without } = source;
      expect(issuesOf(without).IDEMPOTENCY_HASH_SECRET).toBe(
        `is required when APP_ENV=${String(source.APP_ENV)}`,
      );
      expect(
        issuesOf({ ...source, IDEMPOTENCY_HASH_SECRET: DEV_ONLY.idempotencyHashSecret })
          .IDEMPOTENCY_HASH_SECRET,
      ).toBe(`must not be the development default when APP_ENV=${String(source.APP_ENV)}`);
    }
    expect(loadEnv(STAGING).idempotencyHashSecret).toBe(STAGING.IDEMPOTENCY_HASH_SECRET);
  });

  it('is at least 32 bytes, and never the IP key; the value is never printed', () => {
    const short = SENSITIVE_MARKER.slice(0, 20);
    const issues = issuesOf({ ...PROD, IDEMPOTENCY_HASH_SECRET: short });
    expect(issues.IDEMPOTENCY_HASH_SECRET).toBe('must be at least 32 bytes long');
    // Bytes, not characters: 16 two-byte letters are 32 bytes.
    expect(loadEnv({ ...DEV, IDEMPOTENCY_HASH_SECRET: 'č'.repeat(16) }).appEnv).toBe('development');
    for (const source of [DEV, PROD]) {
      const same = issuesOf({
        ...source,
        IDEMPOTENCY_HASH_SECRET: String(source.IP_HASH_SECRET),
      });
      expect(same.IDEMPOTENCY_HASH_SECRET).toBe('must not be the same as IP_HASH_SECRET');
    }
    expect(JSON.stringify(issues)).not.toContain(short);
  });
});

describe('loadEnv() in staging and production', () => {
  it('accepts a hardened staging environment and turns on secure cookies', () => {
    const env = loadEnv(STAGING);
    expect(env.appEnv).toBe('staging');
    expect(env.secureCookies).toBe(true);
    expect(env.mfaEnforcement).toBe(true);
    expect(env.databaseMigrationUrl).toBeUndefined();
  });

  it.each([
    ['no sslmode', `postgresql://tf_runtime:${SENSITIVE_MARKER}@db.internal:5432/tableflow`],
    [
      'sslmode=disable',
      `postgresql://tf_runtime:${SENSITIVE_MARKER}@db.internal/tableflow?sslmode=disable`,
    ],
    [
      'sslmode=prefer',
      `postgresql://tf_runtime:${SENSITIVE_MARKER}@db.internal/tableflow?sslmode=prefer`,
    ],
    [
      'sslmode=no-verify',
      `postgresql://tf_runtime:${SENSITIVE_MARKER}@db.internal/tableflow?sslmode=no-verify`,
    ],
  ])('staging refuses a database connection without verified TLS (%s)', (_label, url) => {
    const issues = issuesOf({ ...STAGING, DATABASE_URL: url });
    expect(issues).toEqual({
      DATABASE_URL: 'must set sslmode=verify-full (verified TLS) outside development',
    });
    expect(JSON.stringify(issues)).not.toContain(SENSITIVE_MARKER);
  });

  it('staging accepts only sslmode=verify-full, and refuses libpq compatibility mode', () => {
    const url = (query: string) =>
      `postgresql://tf_runtime:${SENSITIVE_MARKER}@db.internal/tableflow?${query}`;
    expect(loadEnv({ ...STAGING, DATABASE_URL: url('sslmode=verify-full') }).appEnv).toBe(
      'staging',
    );
    for (const mode of ['require', 'verify-ca']) {
      expect(issuesOf({ ...STAGING, DATABASE_URL: url(`sslmode=${mode}`) })).toEqual({
        DATABASE_URL: 'must set sslmode=verify-full (verified TLS) outside development',
      });
    }
    expect(
      issuesOf({ ...STAGING, DATABASE_URL: url('sslmode=verify-full&uselibpqcompat=true') }),
    ).toEqual({
      DATABASE_URL: 'must not set uselibpqcompat (it weakens sslmode) outside development',
    });
  });

  it('staging refuses Redis without TLS and a migration URL without verified TLS', () => {
    expect(
      issuesOf({
        ...STAGING,
        REDIS_URL: 'redis://cache.internal:6379',
        DATABASE_MIGRATION_URL: `postgresql://tf_owner:${SENSITIVE_MARKER}@db.internal/tableflow`,
      }),
    ).toEqual({
      REDIS_URL: 'must use rediss:// (TLS) outside development',
      DATABASE_MIGRATION_URL: 'must set sslmode=verify-full (verified TLS) outside development',
    });
    expect(() =>
      loadToolingEnv({
        APP_ENV: 'staging',
        DATABASE_MIGRATION_URL: `postgresql://tf_owner:${SENSITIVE_MARKER}@db.internal/tableflow`,
      }),
    ).toThrow(EnvValidationError);
    expect(
      loadToolingEnv({
        APP_ENV: 'staging',
        DATABASE_MIGRATION_URL: `postgresql://tf_owner:${SENSITIVE_MARKER}@db.internal/tableflow?sslmode=verify-full`,
      }).appEnv,
    ).toBe('staging');
  });

  it.each(['staging', 'production'])('%s requires an https origin', (appEnv) => {
    expect(
      issuesOf({ ...PROD, APP_ENV: appEnv, WEB_ORIGIN: 'http://app.tableflow.example' }),
    ).toHaveProperty('WEB_ORIGIN');
  });

  it.each(['staging', 'production'])('%s cannot disable MFA enforcement', (appEnv) => {
    expect(issuesOf({ ...PROD, APP_ENV: appEnv, MFA_ENFORCEMENT: 'false' })).toHaveProperty(
      'MFA_ENFORCEMENT',
    );
  });

  it.each(['staging', 'production'])('%s rejects the development secrets', (appEnv) => {
    const issues = issuesOf({
      ...PROD,
      APP_ENV: appEnv,
      IP_HASH_SECRET: DEV_ONLY.ipHashSecret,
      MFA_ENCRYPTION_KEY: DEV_ONLY.mfaEncryptionKey,
    });
    expect(issues).toHaveProperty('IP_HASH_SECRET');
    expect(issues).toHaveProperty('MFA_ENCRYPTION_KEY');
  });

  it.each([
    'postgresql://tableflow_app:tableflow_app@db.internal:5432/tableflow',
    'postgresql://tableflow:tableflow@db.internal:5432/tableflow',
    'postgresql://postgres:postgres@db.internal:5432/tableflow',
    'postgresql://tf_runtime@db.internal:5432/tableflow',
  ])('staging rejects development or empty database credentials (%s)', (url) => {
    expect(issuesOf({ ...STAGING, DATABASE_URL: url })).toHaveProperty('DATABASE_URL');
    expect(
      issuesOf({
        ...STAGING,
        DATABASE_MIGRATION_URL: url.replace('db.internal', 'other.internal'),
      }),
    ).toHaveProperty('DATABASE_MIGRATION_URL');
  });

  it.each(['staging', 'production'])(
    '%s forbids the console email provider (it would log live links)',
    (appEnv) => {
      expect(issuesOf({ ...STAGING, ...S3, APP_ENV: appEnv, EMAIL_PROVIDER: 'console' })).toEqual({
        EMAIL_PROVIDER: `the "console" provider is not allowed when APP_ENV=${appEnv}`,
      });
      expect(loadEnv(STAGING).emailProvider).toBe('smtp');
    },
  );

  it('smtp needs host, user, password and sender; the password is never printed', () => {
    const issues = issuesOf({
      ...STAGING,
      SMTP_HOST: undefined,
      SMTP_USER: undefined,
      SMTP_PASSWORD: undefined,
      EMAIL_FROM: undefined,
    });
    expect(issues).toEqual({
      SMTP_HOST: 'is required when EMAIL_PROVIDER=smtp',
      SMTP_USER: 'is required when EMAIL_PROVIDER=smtp',
      SMTP_PASSWORD: 'is required when EMAIL_PROVIDER=smtp',
      EMAIL_FROM: 'is required when EMAIL_PROVIDER=smtp',
    });
    const env = loadEnv(STAGING);
    expect(env.smtp).toEqual({
      host: 'smtp.mail.example',
      port: 587,
      tls: 'starttls',
      user: 'tableflow',
      password: SENSITIVE_MARKER,
      from: 'TableFlow <no-reply@tableflow.example>',
    });
    expect(loadEnv({ ...DEV }).smtp).toBeUndefined();
  });

  it('a production environment with smtp and s3 is valid', () => {
    const env = loadEnv({ ...PROD, ...S3 });
    expect(env).toMatchObject({
      appEnv: 'production',
      emailProvider: 'smtp',
      storageProvider: 's3',
    });
  });

  it('MFA key rotation: previous keys decrypt only, and must differ from the current key', () => {
    const previous = Buffer.alloc(32, 9).toString('base64');
    expect(
      loadEnv({ ...STAGING, MFA_PREVIOUS_ENCRYPTION_KEYS: ` ${previous} ` })
        .mfaPreviousEncryptionKeys,
    ).toEqual([previous]);
    expect(issuesOf({ ...STAGING, MFA_PREVIOUS_ENCRYPTION_KEYS: REAL_MFA_KEY })).toEqual({
      MFA_PREVIOUS_ENCRYPTION_KEYS: 'must not contain the current MFA_ENCRYPTION_KEY',
    });
    expect(loadEnv(STAGING).mfaPreviousEncryptionKeys).toEqual([]);
  });

  it('production accepts only s3 storage', () => {
    for (const provider of ['local', 'memory', undefined]) {
      expect(issuesOf({ ...PROD, STORAGE_PROVIDER: provider })).toHaveProperty('STORAGE_PROVIDER');
    }
    expect(issuesOf(PROD)).toEqual({
      STORAGE_PROVIDER: 'the "local" provider is not allowed when APP_ENV=production',
    });
  });

  it('s3 settings: all four are required, the secret is never printed', () => {
    const env = loadEnv({ ...STAGING, ...S3 });
    expect(env.storageProvider).toBe('s3');
    expect(env.s3).toEqual({
      bucket: 'tableflow-media-eu',
      region: 'eu-central-1',
      endpoint: undefined,
      accessKeyId: 'AKIAEXAMPLEEXAMPLE00',
      secretAccessKey: SENSITIVE_MARKER,
      forcePathStyle: false,
      directUploads: true,
    });
    expect(Object.isFrozen(env.s3)).toBe(true);

    expect(
      issuesOf({
        ...STAGING,
        STORAGE_PROVIDER: 's3',
        STORAGE_LOCAL_DIR: undefined,
      }),
    ).toEqual({
      S3_BUCKET: 'is required when STORAGE_PROVIDER=s3',
      S3_REGION: 'is required when STORAGE_PROVIDER=s3',
      S3_ACCESS_KEY_ID: 'is required when STORAGE_PROVIDER=s3',
      S3_SECRET_ACCESS_KEY: 'is required when STORAGE_PROVIDER=s3',
    });
    try {
      loadEnv({ ...STAGING, ...S3, S3_BUCKET: 'Not A Bucket' });
      throw new Error('Expected loadEnv to throw');
    } catch (error) {
      expect((error as Error).message).toContain('S3_BUCKET');
      expect((error as Error).message).not.toContain(SENSITIVE_MARKER);
      expect((error as Error).message).not.toContain('Not A Bucket');
    }
  });

  it('an S3-compatible endpoint must be https outside development, and carry no credentials', () => {
    expect(
      loadEnv({
        ...STAGING,
        ...S3,
        S3_ENDPOINT: 'https://fsn1.your-objectstorage.example',
        S3_FORCE_PATH_STYLE: 'true',
      }).s3,
    ).toMatchObject({ endpoint: 'https://fsn1.your-objectstorage.example', forcePathStyle: true });
    expect(issuesOf({ ...STAGING, ...S3, S3_ENDPOINT: 'http://minio.internal:9000' })).toEqual({
      S3_ENDPOINT: 'must use https when APP_ENV=staging',
    });
    for (const endpoint of [
      'https://user:pass@s3.example',
      'ftp://s3.example',
      'not a url',
      'https://s3.example/?x=1',
    ]) {
      expect(issuesOf({ ...STAGING, ...S3, S3_ENDPOINT: endpoint })).toHaveProperty('S3_ENDPOINT');
    }
    // Development may talk to a local S3-compatible server over http.
    expect(
      loadEnv({ ...DEV, ...S3, STORAGE_LOCAL_DIR: undefined, S3_ENDPOINT: 'http://localhost:9000' })
        .s3?.endpoint,
    ).toBe('http://localhost:9000');
  });

  it('staging may use local storage, but only with an absolute directory', () => {
    expect(loadEnv(STAGING)).toMatchObject({
      storageProvider: 'local',
      storageLocalDir: '/var/lib/tableflow/storage',
    });
    for (const directory of [undefined, 'data/storage', './storage', '../storage']) {
      expect(issuesOf({ ...STAGING, STORAGE_LOCAL_DIR: directory })).toEqual({
        STORAGE_LOCAL_DIR: 'must be an absolute path when APP_ENV=staging',
      });
    }
  });

  it('production accepts only smtp for e-mail', () => {
    for (const provider of ['console', 'memory', undefined]) {
      expect(issuesOf({ ...PROD, ...S3, EMAIL_PROVIDER: provider })).toHaveProperty(
        'EMAIL_PROVIDER',
      );
    }
  });

  it('never prints the database password when rejecting credentials', () => {
    try {
      loadEnv({ ...PROD, WEB_ORIGIN: 'http://insecure.example' });
    } catch (error) {
      expect((error as Error).message).not.toContain(SENSITIVE_MARKER);
      return;
    }
    throw new Error('Expected loadEnv to throw');
  });
});

describe('loadToolingEnv()', () => {
  it('requires only the owner connection', () => {
    expect(loadToolingEnv({ DATABASE_MIGRATION_URL: DEV.DATABASE_MIGRATION_URL })).toEqual({
      appEnv: 'development',
      databaseMigrationUrl: DEV.DATABASE_MIGRATION_URL,
      webOrigin: undefined,
    });
  });

  it('fails without it and never echoes values', () => {
    expect(() => loadToolingEnv({})).toThrow(EnvValidationError);
    try {
      loadToolingEnv({ DATABASE_MIGRATION_URL: `mysql://x:${SENSITIVE_MARKER}@h/db` });
    } catch (error) {
      expect((error as Error).message).toContain('DATABASE_MIGRATION_URL');
      expect((error as Error).message).not.toContain(SENSITIVE_MARKER);
      return;
    }
    throw new Error('Expected loadToolingEnv to throw');
  });
});

describe('loadLegalEnv() (A-219)', () => {
  // Made up for this test: a valid check digit, nobody's OIB on purpose.
  const COMPANY: Source = {
    LEGAL_OPERATOR_NAME: 'TEST d.o.o.',
    LEGAL_OPERATOR_OIB: '00000000001',
    LEGAL_OPERATOR_ADDRESS: 'Testna ulica 1, Zagreb',
    LEGAL_PRIVACY_EMAIL: 'privatnost@tableflow.test',
  };
  const errorOf = (source: Source): EnvValidationError => {
    try {
      loadLegalEnv(source);
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      return error as EnvValidationError;
    }
    throw new Error('Expected loadLegalEnv to throw');
  };

  it.each(['development', 'test', undefined])(
    'APP_ENV=%s starts without company data: null, never made up',
    (appEnv) => {
      const env = loadLegalEnv({ APP_ENV: appEnv, LEGAL_OPERATOR_NAME: '  ' });
      expect(env.operator).toEqual({ name: null, oib: null, address: null, email: null });
      expect(env).toMatchObject({ noteRetentionDays: 30, sessionRetentionDays: 30 });
    },
  );

  it.each(['staging', 'production'])('%s needs every field, all named at once', (appEnv) => {
    const error = errorOf({ APP_ENV: appEnv });
    expect(error.issues).toEqual(
      LEGAL_VARIABLES.map((variable) => ({
        variable,
        message: `is required when APP_ENV=${appEnv}`,
      })),
    );
    for (const variable of LEGAL_VARIABLES) {
      for (const empty of [undefined, '', '   ']) {
        const one = errorOf({ ...COMPANY, APP_ENV: appEnv, [variable]: empty });
        expect(one.issues.map((issue) => issue.variable)).toEqual([variable]);
        // Names only: nothing of what IS set.
        for (const value of Object.values(COMPANY)) expect(one.message).not.toContain(value);
      }
    }
  });

  it.each(['staging', 'production'])('%s starts with valid data', (appEnv) => {
    expect(loadLegalEnv({ ...COMPANY, APP_ENV: appEnv })).toEqual({
      appEnv,
      operator: {
        name: 'TEST d.o.o.',
        oib: '00000000001',
        address: 'Testna ulica 1, Zagreb',
        email: 'privatnost@tableflow.test',
      },
      noteRetentionDays: 30,
      sessionRetentionDays: 30,
    });
  });

  it.each([
    ['LEGAL_OPERATOR_OIB', '00000000002', 'must be an OIB: 11 digits with a valid check digit'],
    ['LEGAL_OPERATOR_OIB', '1234', 'must be an OIB: 11 digits with a valid check digit'],
    ['LEGAL_PRIVACY_EMAIL', 'privatnost.tableflow.test', 'must be an e-mail address'],
  ])('a wrong %s is refused everywhere, without its value', (variable, value, message) => {
    for (const appEnv of ['development', 'staging', 'production']) {
      const error = errorOf({ ...COMPANY, APP_ENV: appEnv, [variable]: value });
      expect(error.issues).toEqual([{ variable, message }]);
      expect(error.message).not.toContain(value);
    }
  });

  it("the periods are the worker's: the same values, the same limits", () => {
    const periods = { ORDER_NOTE_RETENTION_DAYS: '14', GUEST_SESSION_RETENTION_DAYS: '61' };
    const worker = loadWorkerEnv({
      ...periods,
      WORKER_DATABASE_URL: 'postgresql://tableflow_worker:tableflow_worker@localhost/tableflow',
      REDIS_URL: 'redis://localhost:6379',
    });
    expect(loadLegalEnv(periods)).toMatchObject({
      noteRetentionDays: worker.orderNoteRetentionDays,
      sessionRetentionDays: worker.guestSessionRetentionDays,
    });
    for (const value of ['0', '366', '1.5', 'trideset']) {
      expect(errorOf({ ORDER_NOTE_RETENTION_DAYS: value }).issues[0]?.variable).toBe(
        'ORDER_NOTE_RETENTION_DAYS',
      );
    }
  });
});

describe('loadWorkerEnv()', () => {
  const WORKER: Source = {
    WORKER_DATABASE_URL: 'postgresql://tableflow_worker:tableflow_worker@localhost:5432/tableflow',
    REDIS_URL: 'redis://localhost:6379',
  };

  it('needs only the worker connection and Redis; everything else has a default', () => {
    expect(loadWorkerEnv(WORKER)).toEqual({
      appEnv: 'development',
      databaseUrl: WORKER.WORKER_DATABASE_URL,
      redisUrl: WORKER.REDIS_URL,
      logLevel: 'info',
      healthPort: 3002,
      relayIntervalMs: 250,
      relayBatch: 200,
      relayPerVenue: 50,
      cleanupIntervalMinutes: 60,
      analyticsIntervalSeconds: 60,
      outboxAlertSeconds: 30,
      guestSessionRetentionDays: 30,
      orderNoteRetentionDays: 30,
      outboxRetentionHours: 72,
      sentryDsn: undefined,
    });
  });

  it('ORDER_NOTE_RETENTION_DAYS is a whole number of days from 1 to 365 (A-201 part 4)', () => {
    expect(
      loadWorkerEnv({ ...WORKER, ORDER_NOTE_RETENTION_DAYS: '1' }).orderNoteRetentionDays,
    ).toBe(1);
    expect(
      loadWorkerEnv({ ...WORKER, ORDER_NOTE_RETENTION_DAYS: '365' }).orderNoteRetentionDays,
    ).toBe(365);
  });

  it('does not need any secret of the API', () => {
    expect(() => loadWorkerEnv(WORKER)).not.toThrow();
  });

  it('refuses development credentials in staging and production, without printing them', () => {
    for (const appEnv of ['staging', 'production']) {
      try {
        loadWorkerEnv({
          ...WORKER,
          APP_ENV: appEnv,
          WORKER_DATABASE_URL: `${String(WORKER.WORKER_DATABASE_URL)}?sslmode=verify-full`,
          REDIS_URL: 'rediss://cache.internal:6379',
        });
      } catch (error) {
        expect((error as EnvValidationError).issues).toEqual([
          {
            variable: 'WORKER_DATABASE_URL',
            message: `must not use empty or development credentials when APP_ENV=${appEnv}`,
          },
        ]);
        expect((error as Error).message).not.toContain('tableflow_worker:tableflow_worker');
        continue;
      }
      throw new Error('Expected loadWorkerEnv to throw');
    }
    expect(
      loadWorkerEnv({
        ...WORKER,
        APP_ENV: 'production',
        WORKER_DATABASE_URL: `postgresql://tf_worker:${SENSITIVE_MARKER}@db.internal/tableflow?sslmode=verify-full`,
        REDIS_URL: 'rediss://cache.internal:6379',
      }).appEnv,
    ).toBe('production');
  });

  it('staging and production connect to the database and Redis only over verified TLS', () => {
    const secure = {
      ...WORKER,
      APP_ENV: 'staging',
      WORKER_DATABASE_URL: `postgresql://tf_worker:${SENSITIVE_MARKER}@db.internal/tableflow?sslmode=verify-full`,
      REDIS_URL: 'rediss://cache.internal:6379',
    };
    expect(loadWorkerEnv(secure).appEnv).toBe('staging');
    try {
      loadWorkerEnv({
        ...secure,
        WORKER_DATABASE_URL: `postgresql://tf_worker:${SENSITIVE_MARKER}@db.internal/tableflow?sslmode=no-verify`,
        REDIS_URL: 'redis://cache.internal:6379',
      });
      throw new Error('Expected loadWorkerEnv to throw');
    } catch (error) {
      expect((error as EnvValidationError).issues.map((i) => i.variable)).toEqual([
        'WORKER_DATABASE_URL',
        'REDIS_URL',
      ]);
      expect((error as Error).message).not.toContain(SENSITIVE_MARKER);
    }
  });

  it.each([
    ['WORKER_RELAY_INTERVAL_MS', '10'],
    ['WORKER_RELAY_BATCH', '0'],
    ['WORKER_ANALYTICS_INTERVAL_SECONDS', '5'],
    ['GUEST_SESSION_RETENTION_DAYS', '0'],
    ['ORDER_NOTE_RETENTION_DAYS', '0'],
    ['ORDER_NOTE_RETENTION_DAYS', '366'],
    ['ORDER_NOTE_RETENTION_DAYS', '1.5'],
    ['OUTBOX_RETENTION_HOURS', 'abc'],
  ])('%s=%s is out of range', (variable, value) => {
    expect(() => loadWorkerEnv({ ...WORKER, [variable]: value })).toThrow(EnvValidationError);
  });
});

describe('one server (A-217)', () => {
  const PRIVATE: Source = {
    ...PROD,
    ...S3,
    REDIS_URL: `redis://:${SENSITIVE_MARKER}@redis:6379`,
    REDIS_PRIVATE_NETWORK: 'true',
  };

  it('accepts Redis without TLS only as a container of the same server, with a password', () => {
    expect(loadEnv(PRIVATE).redisUrl).toBe(PRIVATE.REDIS_URL);
    expect(issuesOf({ ...PRIVATE, REDIS_PRIVATE_NETWORK: undefined })).toEqual({
      REDIS_URL: 'must use rediss:// (TLS) outside development',
    });
    for (const host of ['cache.internal', '10.0.0.5', 'localhost', 'redis.example.com']) {
      expect(
        issuesOf({ ...PRIVATE, REDIS_URL: `redis://:${SENSITIVE_MARKER}@${host}:6379` }).REDIS_URL,
        host,
      ).toContain('must name a container of the same server');
    }
    for (const url of ['redis://redis:6379', 'redis://:short@redis:6379']) {
      expect(issuesOf({ ...PRIVATE, REDIS_URL: url }).REDIS_URL).toContain('password');
    }
  });

  it('holds the worker to the same rule', () => {
    const worker: Source = {
      APP_ENV: 'production',
      WORKER_DATABASE_URL: `postgresql://tableflow_worker.ref:${SENSITIVE_MARKER}@db.example:6543/postgres?sslmode=verify-full`,
      REDIS_URL: PRIVATE.REDIS_URL,
    };
    expect(() => loadWorkerEnv(worker)).toThrow('REDIS_URL must use rediss://');
    expect(loadWorkerEnv({ ...worker, REDIS_PRIVATE_NETWORK: 'true' }).redisUrl).toBe(
      PRIVATE.REDIS_URL,
    );
  });

  it('S3_DIRECT_UPLOADS=false sends uploads through the API', () => {
    expect(loadEnv(PRIVATE).s3?.directUploads).toBe(true);
    expect(loadEnv({ ...PRIVATE, S3_DIRECT_UPLOADS: 'false' }).s3?.directUploads).toBe(false);
  });

  it('SMTP_TLS=none is for a local mail catcher, without an account, and nowhere else', () => {
    const mailpit: Source = {
      EMAIL_PROVIDER: 'smtp',
      SMTP_HOST: 'localhost',
      SMTP_PORT: '1025',
      SMTP_TLS: 'none',
      EMAIL_FROM: 'TableFlow <no-reply@tableflow.example>',
    };
    expect(loadEnv({ ...DEV, ...mailpit }).smtp).toMatchObject({ tls: 'none', user: '' });
    for (const appEnv of ['staging', 'production']) {
      expect(issuesOf({ ...PRIVATE, ...mailpit, APP_ENV: appEnv }).SMTP_TLS).toContain(
        'must be starttls or implicit',
      );
    }
  });

  it('migrations refuse the transaction pooler', () => {
    const url = (port: number) =>
      `postgresql://tableflow:${SENSITIVE_MARKER}@db.example:${String(port)}/postgres?sslmode=verify-full`;
    expect(() =>
      loadToolingEnv({ APP_ENV: 'production', DATABASE_MIGRATION_URL: url(6543) }),
    ).toThrow('not port 6543');
    expect(() =>
      loadToolingEnv({ APP_ENV: 'production', DATABASE_MIGRATION_URL: url(5432) }),
    ).not.toThrow();
  });
});

describe('loadBackupEnv() (A-217)', () => {
  const RECIPIENT = `age1${'q'.repeat(58)}`;
  const BACKUP: Source = {
    ...S3,
    APP_ENV: 'production',
    S3_ENDPOINT: 'https://ref.storage.supabase.co/storage/v1/s3',
    BACKUP_S3_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com',
    BACKUP_S3_REGION: 'eu-central-003',
    BACKUP_S3_BUCKET: 'tableflow-backup',
    BACKUP_S3_ACCESS_KEY_ID: 'key',
    BACKUP_S3_SECRET_ACCESS_KEY: SENSITIVE_MARKER,
    BACKUP_AGE_RECIPIENT: RECIPIENT,
  };
  const problem = (source: Source): string => {
    try {
      loadBackupEnv(source);
    } catch (error) {
      expect((error as Error).message).not.toContain(SENSITIVE_MARKER);
      return (error as Error).message;
    }
    throw new Error('Expected loadBackupEnv to throw');
  };

  it('reads both buckets and the public key', () => {
    const env = loadBackupEnv(BACKUP);
    expect(env.backups.bucket).toBe('tableflow-backup');
    expect(env.images?.bucket).toBe('tableflow-media-eu');
    expect(env.ageRecipient).toBe(RECIPIENT);
  });

  it('never takes a private key, the live bucket, plain http or a backup without images', () => {
    expect(
      problem({ ...BACKUP, BACKUP_AGE_RECIPIENT: `AGE-SECRET-KEY-1${'Q'.repeat(58)}` }),
    ).toContain('BACKUP_AGE_RECIPIENT must be an age PUBLIC key');
    expect(
      problem({
        ...BACKUP,
        BACKUP_S3_ENDPOINT: BACKUP.S3_ENDPOINT,
        BACKUP_S3_BUCKET: BACKUP.S3_BUCKET,
      }),
    ).toContain('must not be the bucket of the live images');
    expect(problem({ ...BACKUP, BACKUP_S3_ENDPOINT: 'http://minio:9000' })).toContain(
      'BACKUP_S3_ENDPOINT must use https',
    );
    expect(
      problem({
        ...BACKUP,
        S3_BUCKET: undefined,
        S3_REGION: undefined,
        S3_ACCESS_KEY_ID: undefined,
        S3_SECRET_ACCESS_KEY: undefined,
      }),
    ).toContain('the images are backed up too');
  });
});
