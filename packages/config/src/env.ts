import { isValidOib } from '@tableflow/shared';
import { z } from 'zod';

/**
 * Environment validation. Fail fast at process start, and NEVER print a value:
 * error messages contain variable names and reasons only.
 */

export const APP_ENVS = ['development', 'test', 'staging', 'production'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * `console` prints mail to stdout (development only: it would put live reset
 * and invitation links into the log); `memory` keeps it in process (tests);
 * `smtp` delivers through any SMTP relay over verified TLS (staging,
 * production; A-170).
 */
export const EMAIL_PROVIDERS = ['console', 'memory', 'smtp'] as const;

/**
 * How the SMTP connection is encrypted. `none` is for a mail catcher on the
 * developer's own machine (Mailpit, A-217) and refused in staging and production.
 */
export const SMTP_TLS_MODES = ['starttls', 'implicit', 'none'] as const;
export type SmtpTlsMode = (typeof SMTP_TLS_MODES)[number];
export type EmailProviderName = (typeof EMAIL_PROVIDERS)[number];

/**
 * Where objects (QR images, menu images) are kept:
 *  - `s3`:     an S3 or S3-compatible bucket. The only choice for production.
 *  - `local`:  a directory of the machine the API runs on. A container's disk
 *              is not durable and not shared between instances, so `local` is
 *              not allowed in production.
 *  - `memory`: in process, for tests.
 */
export const STORAGE_PROVIDERS = ['local', 'memory', 's3'] as const;
export type StorageProviderName = (typeof STORAGE_PROVIDERS)[number];

/** True for environments that hold real data and must use hardened settings. */
export function isProductionLike(appEnv: AppEnv): boolean {
  return appEnv === 'staging' || appEnv === 'production';
}

/**
 * Well-known development values (.env.example, docker-compose, the role
 * script). They are public, therefore forbidden in staging and production.
 */
export const DEV_ONLY = {
  ipHashSecret: 'dev-only-ip-hash-secret-change-me-0000000000',
  /** A-203: the key of the idempotency request hash outside staging and production. */
  idempotencyHashSecret: 'dev-only-idempotency-hash-secret-change-me-00',
  /** base64 of the 32 ASCII bytes "tableflow-dev-only-mfa-key-00000". */
  mfaEncryptionKey: 'dGFibGVmbG93LWRldi1vbmx5LW1mYS1rZXktMDAwMDA=',
  databaseCredentials: [
    'tableflow:tableflow',
    'tableflow_app:tableflow_app',
    'tableflow_worker:tableflow_worker',
    'postgres:postgres',
  ] as readonly string[],
} as const;

/**
 * One rule of a rate limit: how many attempts per window. Which rules exist is
 * known to the API (it rejects unknown names at start-up); this package only
 * validates the shape.
 */
export interface RateLimitOverride {
  readonly limit: number;
  readonly windowSeconds: number;
}

const rateLimitOverrides = z
  .string()
  .optional()
  .transform((value, ctx): Readonly<Record<string, RateLimitOverride>> => {
    if (value === undefined) return {};
    const fail = (message: string) => {
      ctx.addIssue({ code: 'custom', message });
      return z.NEVER;
    };
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return fail('must be a JSON object');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return fail('must be a JSON object');
    }
    const result: Record<string, RateLimitOverride> = {};
    for (const [name, rule] of Object.entries(parsed as Record<string, unknown>)) {
      const candidate = rule as { limit?: unknown; windowSeconds?: unknown } | null;
      const limit = candidate?.limit;
      const windowSeconds = candidate?.windowSeconds;
      const valid =
        /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(name) &&
        typeof candidate === 'object' &&
        candidate !== null &&
        Object.keys(candidate).every((key) => key === 'limit' || key === 'windowSeconds') &&
        typeof limit === 'number' &&
        Number.isInteger(limit) &&
        limit >= 1 &&
        limit <= 1_000_000 &&
        typeof windowSeconds === 'number' &&
        Number.isInteger(windowSeconds) &&
        windowSeconds >= 1 &&
        windowSeconds <= 86_400;
      if (!valid) {
        return fail(
          'every entry must be "<ruleName>": {"limit": 1..1000000, "windowSeconds": 1..86400}',
        );
      }
      result[name] = { limit, windowSeconds };
    }
    return result;
  });

/** Git-ignored. Relative to the repository root. */
export const DEFAULT_STORAGE_LOCAL_DIR = '.data/storage';

const REQUIRED = 'is required';
/** A missing variable says so; any other type problem stays generic (values are never echoed). */
const REQUIRED_PARAMS = {
  error: (issue: z.core.$ZodRawIssue) => (issue.input === undefined ? REQUIRED : undefined),
};

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** An https Sentry DSN (https://<key>@<host>/<project id>); optional. */
const sentryDsn = z
  .string()
  .optional()
  .refine((value) => {
    if (value === undefined) return true;
    const url = parseUrl(value);
    return url?.protocol === 'https:' && url.username !== '' && /^\/\d+$/.test(url.pathname);
  }, 'must be an https Sentry DSN (https://<key>@<host>/<project id>)');

const postgresUrl = z.string(REQUIRED_PARAMS).refine((value) => {
  const url = parseUrl(value);
  return (
    url !== undefined &&
    (url.protocol === 'postgresql:' || url.protocol === 'postgres:') &&
    url.hostname !== '' &&
    url.username !== '' &&
    url.pathname.length > 1
  );
}, 'must be a postgresql:// URL with a user, host and database name');

const redisUrl = z.string(REQUIRED_PARAMS).refine((value) => {
  const url = parseUrl(value);
  return (
    url !== undefined &&
    (url.protocol === 'redis:' || url.protocol === 'rediss:') &&
    url.hostname !== ''
  );
}, 'must be a redis:// or rediss:// URL');

/**
 * The one `sslmode` accepted where real data travels: `verify-full` encrypts
 * AND checks the certificate chain and the host name, in node-postgres and in
 * libpq alike. (`require` and `verify-ca` verify fully in today's
 * node-postgres only; libpq, `uselibpqcompat=true` or a later driver treat
 * them as weaker, so they are refused rather than relied on.)
 */
export const VERIFIED_SSL_MODE = 'verify-full';

/**
 * Why a connection URL is not acceptable where real data travels (staging,
 * production): the database only with a verified TLS connection, Redis only
 * over TLS (`rediss://`). A private CA is added with NODE_EXTRA_CA_CERTS or,
 * for PostgreSQL, `sslrootcert=<file>` in the URL. Undefined: acceptable.
 */
export function transportProblem(
  kind: 'postgres' | 'redis',
  value: string,
  options: { readonly privateNetwork?: boolean } = {},
): string | undefined {
  const url = parseUrl(value);
  if (url === undefined) return undefined; // the format rule reports it
  if (kind === 'redis') {
    if (url.protocol === 'rediss:') return undefined;
    if (options.privateNetwork !== true) return 'must use rediss:// (TLS) outside development';
    // REDIS_PRIVATE_NETWORK (A-217): Redis in a container beside this one. A
    // name with a dot, an address or localhost is not a container's name.
    if (!/^[a-z][a-z0-9-]*$/.test(url.hostname) || url.hostname === 'localhost') {
      return 'must name a container of the same server (no dots) with REDIS_PRIVATE_NETWORK=true';
    }
    return decodeURIComponent(url.password).length >= 24
      ? undefined
      : 'must carry a generated password of at least 24 characters with REDIS_PRIVATE_NETWORK=true';
  }
  if (url.searchParams.has('uselibpqcompat')) {
    return 'must not set uselibpqcompat (it weakens sslmode) outside development';
  }
  return url.searchParams.get('sslmode') === VERIFIED_SSL_MODE
    ? undefined
    : `must set sslmode=${VERIFIED_SSL_MODE} (verified TLS) outside development`;
}

const webOrigin = z.string(REQUIRED_PARAMS).refine((value) => {
  const url = parseUrl(value);
  return (
    url !== undefined &&
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.origin === value
  );
}, 'must be an origin such as https://app.example.com (scheme and host, no path, no trailing slash)');

function integer(min: number, max: number, fallback: number) {
  return z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined) return fallback;
      const parsed = /^\d{1,9}$/.test(value) ? Number.parseInt(value, 10) : Number.NaN;
      if (Number.isNaN(parsed) || parsed < min || parsed > max) {
        ctx.addIssue({
          code: 'custom',
          message: `must be an integer between ${min} and ${max}`,
        });
        return z.NEVER;
      }
      return parsed;
    });
}

function oneOf<const T extends readonly [string, ...string[]]>(values: T, fallback: T[number]) {
  return z
    .string()
    .optional()
    .transform((value, ctx): T[number] => {
      if (value === undefined) return fallback;
      if (!values.includes(value)) {
        ctx.addIssue({
          code: 'custom',
          message: `must be one of: ${values.join(', ')}`,
        });
        return z.NEVER;
      }
      return value;
    });
}

function boolean(fallback: boolean) {
  return z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined) return fallback;
      if (value === 'true') return true;
      if (value === 'false') return false;
      ctx.addIssue({ code: 'custom', message: 'must be "true" or "false"' });
      return z.NEVER;
    });
}

/** Standard base64 of exactly 32 bytes (an AES-256 key). */
function isBase64Of32Bytes(value: string): boolean {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) return false;
  const decoded = Buffer.from(value, 'base64');
  return decoded.length === 32 && decoded.toString('base64') === value;
}

const HOSTNAME =
  /^\.?(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

const schema = z
  .object({
    APP_ENV: oneOf(APP_ENVS, 'development'),
    DATABASE_URL: postgresUrl,
    DATABASE_MIGRATION_URL: postgresUrl.optional(),
    REDIS_URL: redisUrl,
    /** Redis without TLS on this server's own container network (A-217). */
    REDIS_PRIVATE_NETWORK: boolean(false),
    API_PORT: integer(1, 65_535, 3001),
    WEB_ORIGIN: webOrigin,
    LOG_LEVEL: oneOf(LOG_LEVELS, 'info'),
    IP_HASH_SECRET: z
      .string(REQUIRED_PARAMS)
      .refine((value) => value.length >= 32, 'must be at least 32 characters long'),
    MFA_ENCRYPTION_KEY: z
      .string(REQUIRED_PARAMS)
      .refine(isBase64Of32Bytes, 'must be the base64 encoding of exactly 32 bytes'),
    /**
     * A-203: the HMAC key of idempotency_keys.request_hash. Required in staging
     * and production; development and test fall back to DEV_ONLY.
     */
    IDEMPOTENCY_HASH_SECRET: z
      .string()
      .refine((value) => Buffer.byteLength(value, 'utf8') >= 32, 'must be at least 32 bytes long')
      .optional(),
    MFA_ENFORCEMENT: boolean(true),
    SESSION_IDLE_MINUTES: integer(5, 1440, 720),
    SESSION_ABSOLUTE_HOURS: integer(1, 720, 168),
    TRUST_PROXY_HOPS: integer(0, 10, 0),
    EMAIL_PROVIDER: oneOf(EMAIL_PROVIDERS, 'console'),
    SMTP_HOST: z
      .string()
      .optional()
      .refine(
        (value) => value === undefined || /^[A-Za-z0-9.-]{1,253}$/.test(value),
        'must be a host name',
      ),
    SMTP_PORT: integer(1, 65_535, 587),
    SMTP_TLS: oneOf(SMTP_TLS_MODES, 'starttls'),
    SMTP_USER: z.string().optional(),
    SMTP_PASSWORD: z.string().optional(),
    EMAIL_FROM: z
      .string()
      .optional()
      .refine(
        (value) =>
          value === undefined ||
          /^([^<>\r\n"]{1,100} )?<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>$|^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(
            value,
          ),
        'must be an address, optionally with a display name ("TableFlow <no-reply@example.hr>")',
      ),
    /** Old keys still able to decrypt stored second factors during a key rotation (A-171). */
    MFA_PREVIOUS_ENCRYPTION_KEYS: z
      .string()
      .optional()
      .refine(
        (value) =>
          value === undefined || value.split(',').every((key) => isBase64Of32Bytes(key.trim())),
        'must be a comma-separated list of base64 keys of exactly 32 bytes',
      ),
    /** Port of the Prometheus metrics endpoint (internal network only); 0 = off. */
    METRICS_PORT: integer(0, 65_535, 0),
    /** Error reports to Sentry (EU region); unset = off. A-174. */
    SENTRY_DSN: sentryDsn,
    STORAGE_PROVIDER: oneOf(STORAGE_PROVIDERS, 'local'),
    STORAGE_LOCAL_DIR: z
      .string()
      .optional()
      .refine(
        (value) => value === undefined || (value.length <= 1024 && !value.includes('\0')),
        'must be a directory path',
      ),
    S3_BUCKET: z
      .string()
      .optional()
      .refine(
        (value) => value === undefined || /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value),
        'must be a bucket name (3-63 characters: lowercase letters, digits, dots, hyphens)',
      ),
    S3_REGION: z
      .string()
      .optional()
      .refine(
        (value) => value === undefined || /^[a-z0-9][a-z0-9-]{0,62}$/.test(value),
        'must be a region name such as eu-central-1',
      ),
    S3_ENDPOINT: z
      .string()
      .optional()
      .refine((value) => {
        if (value === undefined) return true;
        const url = parseUrl(value);
        return (
          url !== undefined &&
          (url.protocol === 'https:' || url.protocol === 'http:') &&
          url.username === '' &&
          url.password === '' &&
          url.search === '' &&
          url.hash === ''
        );
      }, 'must be an http(s) URL without credentials, query or fragment'),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    S3_FORCE_PATH_STYLE: boolean(false),
    /** `false`: uploads go through the API, the browser never talks to the bucket (A-217). */
    S3_DIRECT_UPLOADS: boolean(true),
    RATE_LIMIT_OVERRIDES: rateLimitOverrides,
    GUEST_SESSIONS_PER_CODE_MAX: integer(1, 1000, 60),
    GUEST_SESSIONS_PER_CODE_AND_IP_MAX: integer(1, 1000, 12),
    GUEST_OPEN_ORDERS_PER_SESSION_MAX: integer(1, 50, 3),
    GUEST_OPEN_ORDERS_PER_TABLE_MAX: integer(1, 500, 10),
    REALTIME_REVALIDATE_SECONDS: integer(5, 300, 30),
    COOKIE_DOMAIN: z
      .string()
      .optional()
      .refine(
        (value) => value === undefined || HOSTNAME.test(value),
        'must be a lowercase hostname',
      ),
  })
  .superRefine((env, ctx) => {
    const issue = (variable: string, message: string) => {
      ctx.addIssue({ code: 'custom', path: [variable], message });
    };

    if (env.SESSION_IDLE_MINUTES > env.SESSION_ABSOLUTE_HOURS * 60) {
      issue('SESSION_IDLE_MINUTES', 'must not exceed SESSION_ABSOLUTE_HOURS');
    }
    if (
      env.DATABASE_MIGRATION_URL !== undefined &&
      env.DATABASE_MIGRATION_URL === env.DATABASE_URL
    ) {
      issue(
        'DATABASE_URL',
        'must use the runtime role, not the same connection as DATABASE_MIGRATION_URL',
      );
    }
    if (env.GUEST_SESSIONS_PER_CODE_AND_IP_MAX > env.GUEST_SESSIONS_PER_CODE_MAX) {
      issue('GUEST_SESSIONS_PER_CODE_AND_IP_MAX', 'must not exceed GUEST_SESSIONS_PER_CODE_MAX');
    }
    if (env.GUEST_OPEN_ORDERS_PER_SESSION_MAX > env.GUEST_OPEN_ORDERS_PER_TABLE_MAX) {
      issue('GUEST_OPEN_ORDERS_PER_SESSION_MAX', 'must not exceed GUEST_OPEN_ORDERS_PER_TABLE_MAX');
    }
    if (env.EMAIL_PROVIDER === 'memory' && env.APP_ENV !== 'test') {
      issue('EMAIL_PROVIDER', 'the "memory" provider is only allowed when APP_ENV=test');
    }
    if (env.EMAIL_PROVIDER === 'smtp') {
      for (const variable of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'EMAIL_FROM'] as const) {
        // A local mail catcher (SMTP_TLS=none) knows no accounts.
        const account = variable === 'SMTP_USER' || variable === 'SMTP_PASSWORD';
        if (env[variable] === undefined && !(account && env.SMTP_TLS === 'none')) {
          issue(variable, 'is required when EMAIL_PROVIDER=smtp');
        }
      }
    }
    if (
      env.MFA_PREVIOUS_ENCRYPTION_KEYS?.split(',').some(
        (key) => key.trim() === env.MFA_ENCRYPTION_KEY,
      ) === true
    ) {
      issue('MFA_PREVIOUS_ENCRYPTION_KEYS', 'must not contain the current MFA_ENCRYPTION_KEY');
    }
    if (env.STORAGE_PROVIDER === 'memory' && env.APP_ENV !== 'test') {
      issue('STORAGE_PROVIDER', 'the "memory" provider is only allowed when APP_ENV=test');
    }
    if (env.STORAGE_PROVIDER === 's3') {
      for (const variable of [
        'S3_BUCKET',
        'S3_REGION',
        'S3_ACCESS_KEY_ID',
        'S3_SECRET_ACCESS_KEY',
      ] as const) {
        if (env[variable] === undefined) issue(variable, 'is required when STORAGE_PROVIDER=s3');
      }
    }

    if (
      env.IDEMPOTENCY_HASH_SECRET !== undefined &&
      env.IDEMPOTENCY_HASH_SECRET === env.IP_HASH_SECRET
    ) {
      issue('IDEMPOTENCY_HASH_SECRET', 'must not be the same as IP_HASH_SECRET');
    }

    if (!isProductionLike(env.APP_ENV)) return;

    // ---- staging and production only -------------------------------------
    if (env.IDEMPOTENCY_HASH_SECRET === undefined) {
      issue('IDEMPOTENCY_HASH_SECRET', `is required when APP_ENV=${env.APP_ENV}`);
    } else if (env.IDEMPOTENCY_HASH_SECRET === DEV_ONLY.idempotencyHashSecret) {
      issue(
        'IDEMPOTENCY_HASH_SECRET',
        `must not be the development default when APP_ENV=${env.APP_ENV}`,
      );
    }
    if (!env.WEB_ORIGIN.startsWith('https://')) {
      issue('WEB_ORIGIN', `must use https when APP_ENV=${env.APP_ENV}`);
    }
    if (!env.MFA_ENFORCEMENT) {
      issue('MFA_ENFORCEMENT', `must not be disabled when APP_ENV=${env.APP_ENV}`);
    }
    if (env.IP_HASH_SECRET === DEV_ONLY.ipHashSecret) {
      issue('IP_HASH_SECRET', `must not be the development default when APP_ENV=${env.APP_ENV}`);
    }
    if (env.MFA_ENCRYPTION_KEY === DEV_ONLY.mfaEncryptionKey) {
      issue(
        'MFA_ENCRYPTION_KEY',
        `must not be the development default when APP_ENV=${env.APP_ENV}`,
      );
    }
    for (const variable of ['DATABASE_URL', 'DATABASE_MIGRATION_URL'] as const) {
      const value = env[variable];
      const url = value === undefined ? undefined : parseUrl(value);
      if (url === undefined) continue;
      const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
      if (url.password === '' || DEV_ONLY.databaseCredentials.includes(credentials)) {
        issue(
          variable,
          `must not use empty or development credentials when APP_ENV=${env.APP_ENV}`,
        );
      }
    }
    for (const variable of ['DATABASE_URL', 'DATABASE_MIGRATION_URL'] as const) {
      const value = env[variable];
      const problem = value === undefined ? undefined : transportProblem('postgres', value);
      if (problem !== undefined) issue(variable, problem);
    }
    const redisProblem = transportProblem('redis', env.REDIS_URL, {
      privateNetwork: env.REDIS_PRIVATE_NETWORK,
    });
    if (redisProblem !== undefined) issue('REDIS_URL', redisProblem);
    if (env.EMAIL_PROVIDER === 'console') {
      // Q-06 decided: it would write live reset and invitation links to the log.
      issue('EMAIL_PROVIDER', `the "console" provider is not allowed when APP_ENV=${env.APP_ENV}`);
    }
    if (env.SMTP_TLS === 'none') {
      issue('SMTP_TLS', `must be starttls or implicit when APP_ENV=${env.APP_ENV}`);
    }
    if (env.APP_ENV === 'production' && env.STORAGE_PROVIDER === 'local') {
      issue('STORAGE_PROVIDER', 'the "local" provider is not allowed when APP_ENV=production');
    }
    if (env.STORAGE_PROVIDER === 's3' && env.S3_ENDPOINT?.startsWith('http://') === true) {
      issue('S3_ENDPOINT', `must use https when APP_ENV=${env.APP_ENV}`);
    }
    if (env.STORAGE_PROVIDER === 'local' && env.STORAGE_LOCAL_DIR?.startsWith('/') !== true) {
      // A relative path depends on the working directory of the process.
      issue('STORAGE_LOCAL_DIR', `must be an absolute path when APP_ENV=${env.APP_ENV}`);
    }
  });

export interface S3Settings {
  readonly bucket: string;
  readonly region: string;
  /** For S3-compatible services; undefined means AWS. */
  readonly endpoint: string | undefined;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly forcePathStyle: boolean;
  /** Whether browsers may upload straight to the bucket (pre-signed URLs). Default: yes. */
  readonly directUploads?: boolean;
}

export interface SmtpSettings {
  readonly host: string;
  readonly port: number;
  /**
   * `starttls`: STARTTLS is required (usually port 587); `implicit`: TLS from
   * the first byte (465); `none`: a local mail catcher, never outside development.
   */
  readonly tls: SmtpTlsMode;
  readonly user: string;
  readonly password: string;
  readonly from: string;
}

export interface Env {
  readonly appEnv: AppEnv;
  /** Runtime role connection (subject to Row Level Security). */
  readonly databaseUrl: string;
  /** Owner role connection. Only migration/seed tooling may use it; absent at runtime. */
  readonly databaseMigrationUrl: string | undefined;
  readonly redisUrl: string;
  readonly apiPort: number;
  readonly webOrigin: string;
  readonly logLevel: LogLevel;
  readonly ipHashSecret: string;
  /** HMAC key of the idempotency request hash (A-203). Never logged. */
  readonly idempotencyHashSecret: string;
  /** base64 of a 32-byte AES-256-GCM key. */
  readonly mfaEncryptionKey: string;
  readonly mfaEnforcement: boolean;
  readonly sessionIdleMinutes: number;
  readonly sessionAbsoluteHours: number;
  readonly trustProxyHops: number;
  readonly emailProvider: EmailProviderName;
  /** Present exactly when emailProvider is `smtp`. The password is never logged or printed. */
  readonly smtp: SmtpSettings | undefined;
  /** base64 keys that may still decrypt second factors during a rotation; never used to encrypt. */
  readonly mfaPreviousEncryptionKeys: readonly string[];
  /** Prometheus endpoint port of the API; 0 = off. */
  readonly metricsPort: number;
  /** Sentry DSN; undefined = error reports off. */
  readonly sentryDsn: string | undefined;
  readonly storageProvider: StorageProviderName;
  /** Directory of the `local` storage provider. Relative paths are resolved by the API against the repository root. */
  readonly storageLocalDir: string;
  /** Present exactly when storageProvider is `s3`. The secret is never logged or printed. */
  readonly s3: S3Settings | undefined;
  /**
   * Replaces individual rate limits of the API (`RATE_LIMIT_OVERRIDES`, JSON).
   * Rule names are checked by the API at start-up.
   */
  readonly rateLimitOverrides: Readonly<Record<string, RateLimitOverride>>;
  /** Live guest sessions one QR code may hold; beyond it the stalest idle session makes room. */
  readonly guestSessionsPerCodeMax: number;
  /** The same, for one client address at one QR code. */
  readonly guestSessionsPerCodeAndIpMax: number;
  /** Orders one guest session may have that no staff member has seen yet. */
  readonly guestOpenOrdersPerSessionMax: number;
  /** The same, for all guests at one table together. */
  readonly guestOpenOrdersPerTableMax: number;
  /**
   * How often every open realtime connection is checked again against live
   * data (session revoked or expired, membership changed, venue suspended).
   * Revocations through the API also end connections at once; this bounds the
   * delay for everything else.
   */
  readonly realtimeRevalidateSeconds: number;
  readonly cookieDomain: string | undefined;
  /** Cookies carry the Secure flag in staging and production. */
  readonly secureCookies: boolean;
}

export interface EnvIssue {
  readonly variable: string;
  readonly message: string;
}

export class EnvValidationError extends Error {
  readonly issues: readonly EnvIssue[];

  constructor(issues: readonly EnvIssue[]) {
    super(
      `Invalid environment configuration:\n${issues
        .map((entry) => `  - ${entry.variable} ${entry.message}`)
        .join('\n')}`,
    );
    this.name = 'EnvValidationError';
    this.issues = issues;
  }
}

/**
 * Turns a Zod issue into a message that can never contain the offending value.
 * Only messages authored in this file (custom issues) are passed through; any
 * built-in Zod message is replaced by a generic one.
 */
function describe(issue: z.core.$ZodIssue): string {
  if (issue.code === 'custom') return issue.message;
  if (issue.code === 'invalid_type' && issue.message === REQUIRED) return REQUIRED;
  return 'has an invalid value';
}

/** Empty strings (e.g. `COOKIE_DOMAIN=` in a .env file) are treated as unset. */
function withoutEmpty(
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string' && value.trim() !== '') result[key] = value.trim();
  }
  return result;
}

/** Validates the environment. Throws EnvValidationError listing every problem at once. */
export function loadEnv(source: Readonly<Record<string, string | undefined>> = process.env): Env {
  const parsed = schema.safeParse(withoutEmpty(source));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      variable: String(issue.path[0] ?? 'environment'),
      message: describe(issue),
    }));
    throw new EnvValidationError(issues);
  }
  const env = parsed.data;
  return Object.freeze({
    appEnv: env.APP_ENV,
    databaseUrl: env.DATABASE_URL,
    databaseMigrationUrl: env.DATABASE_MIGRATION_URL,
    redisUrl: env.REDIS_URL,
    apiPort: env.API_PORT,
    webOrigin: env.WEB_ORIGIN,
    logLevel: env.LOG_LEVEL,
    ipHashSecret: env.IP_HASH_SECRET,
    idempotencyHashSecret: env.IDEMPOTENCY_HASH_SECRET ?? DEV_ONLY.idempotencyHashSecret,
    mfaEncryptionKey: env.MFA_ENCRYPTION_KEY,
    mfaEnforcement: env.MFA_ENFORCEMENT,
    sessionIdleMinutes: env.SESSION_IDLE_MINUTES,
    sessionAbsoluteHours: env.SESSION_ABSOLUTE_HOURS,
    trustProxyHops: env.TRUST_PROXY_HOPS,
    emailProvider: env.EMAIL_PROVIDER,
    smtp:
      env.EMAIL_PROVIDER === 'smtp'
        ? Object.freeze({
            // Presence is guaranteed by the validation above.
            host: env.SMTP_HOST ?? '',
            port: env.SMTP_PORT,
            tls: env.SMTP_TLS,
            user: env.SMTP_USER ?? '',
            password: env.SMTP_PASSWORD ?? '',
            from: env.EMAIL_FROM ?? '',
          })
        : undefined,
    mfaPreviousEncryptionKeys: Object.freeze(
      env.MFA_PREVIOUS_ENCRYPTION_KEYS === undefined
        ? []
        : env.MFA_PREVIOUS_ENCRYPTION_KEYS.split(',').map((key) => key.trim()),
    ),
    metricsPort: env.METRICS_PORT,
    sentryDsn: env.SENTRY_DSN,
    storageProvider: env.STORAGE_PROVIDER,
    storageLocalDir: env.STORAGE_LOCAL_DIR ?? DEFAULT_STORAGE_LOCAL_DIR,
    s3:
      env.STORAGE_PROVIDER === 's3'
        ? Object.freeze({
            // Presence is guaranteed by the validation above.
            bucket: env.S3_BUCKET ?? '',
            region: env.S3_REGION ?? '',
            endpoint: env.S3_ENDPOINT,
            accessKeyId: env.S3_ACCESS_KEY_ID ?? '',
            secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? '',
            forcePathStyle: env.S3_FORCE_PATH_STYLE,
            directUploads: env.S3_DIRECT_UPLOADS,
          })
        : undefined,
    rateLimitOverrides: Object.freeze(env.RATE_LIMIT_OVERRIDES),
    guestSessionsPerCodeMax: env.GUEST_SESSIONS_PER_CODE_MAX,
    guestSessionsPerCodeAndIpMax: env.GUEST_SESSIONS_PER_CODE_AND_IP_MAX,
    guestOpenOrdersPerSessionMax: env.GUEST_OPEN_ORDERS_PER_SESSION_MAX,
    guestOpenOrdersPerTableMax: env.GUEST_OPEN_ORDERS_PER_TABLE_MAX,
    realtimeRevalidateSeconds: env.REALTIME_REVALIDATE_SECONDS,
    cookieDomain: env.COOKIE_DOMAIN,
    secureCookies: isProductionLike(env.APP_ENV),
  });
}

/** The port of Supabase's connection pooler in transaction mode. */
const TRANSACTION_POOLER_PORT = '6543';

const toolingSchema = z
  .object({
    APP_ENV: oneOf(APP_ENVS, 'development'),
    DATABASE_MIGRATION_URL: postgresUrl,
    WEB_ORIGIN: webOrigin.optional(),
  })
  .superRefine((env, ctx) => {
    if (!isProductionLike(env.APP_ENV)) return;
    const problem = transportProblem('postgres', env.DATABASE_MIGRATION_URL);
    if (problem !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_MIGRATION_URL'],
        message: problem,
      });
    }
    // Supabase's transaction pooler (A-217): Prisma's migration lock and
    // pg_dump need one connection for the whole run.
    if (parseUrl(env.DATABASE_MIGRATION_URL)?.port === TRANSACTION_POOLER_PORT) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_MIGRATION_URL'],
        message: `must be the direct connection or the session pooler, not port ${TRANSACTION_POOLER_PORT}`,
      });
    }
  });

export interface ToolingEnv {
  readonly appEnv: AppEnv;
  readonly databaseMigrationUrl: string;
  readonly webOrigin: string | undefined;
}

/**
 * Environment for database tooling (migrations, seed). Deliberately separate
 * from loadEnv(): tooling needs the owner connection, the running application
 * must not have it.
 */
export function loadToolingEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): ToolingEnv {
  const parsed = toolingSchema.safeParse(withoutEmpty(source));
  if (!parsed.success) {
    throw new EnvValidationError(
      parsed.error.issues.map((issue) => ({
        variable: String(issue.path[0] ?? 'environment'),
        message: describe(issue),
      })),
    );
  }
  return Object.freeze({
    appEnv: parsed.data.APP_ENV,
    databaseMigrationUrl: parsed.data.DATABASE_MIGRATION_URL,
    webOrigin: parsed.data.WEB_ORIGIN,
  });
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

/**
 * What the worker deletes after, and what the privacy page says it does
 * (A-218, A-219): one definition, so that the page cannot promise another period.
 */
const retention = {
  GUEST_SESSION_RETENTION_DAYS: integer(1, 3650, 30),
  /** A-201 part 4. EXTERNAL VALIDATION REQUIRED (Q-19). */
  ORDER_NOTE_RETENTION_DAYS: integer(1, 365, 30),
};

const workerSchema = z
  .object({
    APP_ENV: oneOf(APP_ENVS, 'development'),
    /** The worker role (tableflow_worker): worker_* functions only. */
    WORKER_DATABASE_URL: postgresUrl,
    REDIS_URL: redisUrl,
    REDIS_PRIVATE_NETWORK: boolean(false),
    LOG_LEVEL: oneOf(LOG_LEVELS, 'info'),
    WORKER_HEALTH_PORT: integer(0, 65_535, 3002),
    WORKER_RELAY_INTERVAL_MS: integer(50, 10_000, 250),
    WORKER_RELAY_BATCH: integer(1, 1000, 200),
    WORKER_RELAY_PER_VENUE: integer(1, 1000, 50),
    WORKER_CLEANUP_INTERVAL_MINUTES: integer(1, 1440, 60),
    WORKER_ANALYTICS_INTERVAL_SECONDS: integer(10, 3600, 60),
    WORKER_OUTBOX_ALERT_SECONDS: integer(5, 3600, 30),
    ...retention,
    OUTBOX_RETENTION_HOURS: integer(1, 8760, 72),
    SENTRY_DSN: sentryDsn,
  })
  .superRefine((env, ctx) => {
    if (!isProductionLike(env.APP_ENV)) return;
    for (const [variable, problem] of [
      ['WORKER_DATABASE_URL', transportProblem('postgres', env.WORKER_DATABASE_URL)],
      [
        'REDIS_URL',
        transportProblem('redis', env.REDIS_URL, { privateNetwork: env.REDIS_PRIVATE_NETWORK }),
      ],
    ] as const) {
      if (problem !== undefined) {
        ctx.addIssue({ code: 'custom', path: [variable], message: problem });
      }
    }
    const url = parseUrl(env.WORKER_DATABASE_URL);
    if (url === undefined) return;
    const credentials = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    if (url.password === '' || DEV_ONLY.databaseCredentials.includes(credentials)) {
      ctx.addIssue({
        code: 'custom',
        path: ['WORKER_DATABASE_URL'],
        message: `must not use empty or development credentials when APP_ENV=${env.APP_ENV}`,
      });
    }
  });

export interface WorkerEnv {
  readonly appEnv: AppEnv;
  readonly databaseUrl: string;
  readonly redisUrl: string;
  readonly logLevel: LogLevel;
  /** Port of the liveness/readiness endpoint; 0 disables it. */
  readonly healthPort: number;
  /** Pause of the outbox relay when there was nothing to publish. */
  readonly relayIntervalMs: number;
  readonly relayBatch: number;
  readonly relayPerVenue: number;
  readonly cleanupIntervalMinutes: number;
  /** How often changed business days are aggregated (analytics freshness). */
  readonly analyticsIntervalSeconds: number;
  /** The reconciler alerts when the oldest unpublished event is older than this. */
  readonly outboxAlertSeconds: number;
  /** EXTERNAL VALIDATION REQUIRED: the legal retention period of guest session data. */
  readonly guestSessionRetentionDays: number;
  /**
   * After how many days (from the order's creation) the notes of an order are
   * removed (A-201 part 4). EXTERNAL VALIDATION REQUIRED (Q-19): the period
   * and its lawful basis.
   */
  readonly orderNoteRetentionDays: number;
  /** How long published events stay available for catch-up. */
  readonly outboxRetentionHours: number;
  /** Error reports to Sentry (EU region); undefined = off. A-174. */
  readonly sentryDsn: string | undefined;
}

/** Environment of the worker process. Fails fast, never prints a value. */
export function loadWorkerEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): WorkerEnv {
  const parsed = workerSchema.safeParse(withoutEmpty(source));
  if (!parsed.success) {
    throw new EnvValidationError(
      parsed.error.issues.map((issue) => ({
        variable: String(issue.path[0] ?? 'environment'),
        message: describe(issue),
      })),
    );
  }
  const env = parsed.data;
  return Object.freeze({
    appEnv: env.APP_ENV,
    databaseUrl: env.WORKER_DATABASE_URL,
    redisUrl: env.REDIS_URL,
    logLevel: env.LOG_LEVEL,
    healthPort: env.WORKER_HEALTH_PORT,
    relayIntervalMs: env.WORKER_RELAY_INTERVAL_MS,
    relayBatch: env.WORKER_RELAY_BATCH,
    relayPerVenue: env.WORKER_RELAY_PER_VENUE,
    cleanupIntervalMinutes: env.WORKER_CLEANUP_INTERVAL_MINUTES,
    analyticsIntervalSeconds: env.WORKER_ANALYTICS_INTERVAL_SECONDS,
    outboxAlertSeconds: env.WORKER_OUTBOX_ALERT_SECONDS,
    guestSessionRetentionDays: env.GUEST_SESSION_RETENTION_DAYS,
    orderNoteRetentionDays: env.ORDER_NOTE_RETENTION_DAYS,
    outboxRetentionHours: env.OUTBOX_RETENTION_HOURS,
    sentryDsn: env.SENTRY_DSN,
  });
}

// ---------------------------------------------------------------------------
// Web server: the legal pages (A-218, A-219)
// ---------------------------------------------------------------------------

/** Every field the legal pages show about the operator: all of them are required. */
export const LEGAL_VARIABLES = [
  'LEGAL_OPERATOR_NAME',
  'LEGAL_OPERATOR_OIB',
  'LEGAL_OPERATOR_ADDRESS',
  'LEGAL_PRIVACY_EMAIL',
] as const;

const legalSchema = z
  .object({
    APP_ENV: oneOf(APP_ENVS, 'development'),
    LEGAL_OPERATOR_NAME: z.string().optional(),
    LEGAL_OPERATOR_OIB: z
      .string()
      .refine(isValidOib, 'must be an OIB: 11 digits with a valid check digit')
      .optional(),
    LEGAL_OPERATOR_ADDRESS: z.string().optional(),
    LEGAL_PRIVACY_EMAIL: z
      .string()
      .refine((value) => z.email().safeParse(value).success, 'must be an e-mail address')
      .optional(),
    ...retention,
  })
  .superRefine((env, ctx) => {
    if (!isProductionLike(env.APP_ENV)) return;
    for (const variable of LEGAL_VARIABLES) {
      if (env[variable] === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: [variable],
          message: `is required when APP_ENV=${env.APP_ENV}`,
        });
      }
    }
  });

export interface LegalEnv {
  readonly appEnv: AppEnv;
  /** Null: not set (development and test only); the page says so, nothing is made up. */
  readonly operator: {
    readonly name: string | null;
    readonly oib: string | null;
    readonly address: string | null;
    readonly email: string | null;
  };
  readonly noteRetentionDays: number;
  readonly sessionRetentionDays: number;
}

/**
 * What the legal pages state about this installation. Staging and production
 * do not start without the operator's data (A-219). Never prints a value.
 */
export function loadLegalEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): LegalEnv {
  const parsed = legalSchema.safeParse(withoutEmpty(source));
  if (!parsed.success) {
    throw new EnvValidationError(
      parsed.error.issues.map((issue) => ({
        variable: String(issue.path[0] ?? 'environment'),
        message: describe(issue),
      })),
    );
  }
  const env = parsed.data;
  return Object.freeze({
    appEnv: env.APP_ENV,
    operator: Object.freeze({
      name: env.LEGAL_OPERATOR_NAME ?? null,
      oib: env.LEGAL_OPERATOR_OIB ?? null,
      address: env.LEGAL_OPERATOR_ADDRESS ?? null,
      email: env.LEGAL_PRIVACY_EMAIL ?? null,
    }),
    noteRetentionDays: env.ORDER_NOTE_RETENTION_DAYS,
    sessionRetentionDays: env.GUEST_SESSION_RETENTION_DAYS,
  });
}

// ---------------------------------------------------------------------------
// Backups (ops, A-217)
// ---------------------------------------------------------------------------

const s3Endpoint = z
  .string(REQUIRED_PARAMS)
  .refine((value) => parseUrl(value)?.origin !== undefined, 'must be an http(s) URL');
const requiredText = z.string(REQUIRED_PARAMS);

const backupSchema = z
  .object({
    APP_ENV: oneOf(APP_ENVS, 'development'),
    BACKUP_S3_ENDPOINT: s3Endpoint,
    BACKUP_S3_REGION: requiredText,
    BACKUP_S3_BUCKET: requiredText,
    BACKUP_S3_ACCESS_KEY_ID: requiredText,
    BACKUP_S3_SECRET_ACCESS_KEY: requiredText,
    BACKUP_S3_FORCE_PATH_STYLE: boolean(true),
    BACKUP_AGE_RECIPIENT: z
      .string()
      .optional()
      .refine(
        // Bech32, no 1/b/i/o after the separator. A private key
        // (AGE-SECRET-KEY-...) must never be here: the server could then read
        // its own backups.
        (value) => value === undefined || /^age1[02-9ac-hj-np-z]{58}$/.test(value),
        'must be an age PUBLIC key (age1...)',
      ),
    BACKUP_HEARTBEAT_URL: z
      .string()
      .optional()
      .refine(
        (value) => value === undefined || value.startsWith('https://'),
        'must be an https URL',
      ),
    // The live images, to copy them (the API's own variables).
    S3_ENDPOINT: s3Endpoint.optional(),
    S3_REGION: z.string().optional(),
    S3_BUCKET: z.string().optional(),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    S3_FORCE_PATH_STYLE: boolean(false),
  })
  .superRefine((env, ctx) => {
    const issue = (variable: string, message: string) => {
      ctx.addIssue({ code: 'custom', path: [variable], message });
    };
    const images = ['S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;
    if (images.some((variable) => env[variable] !== undefined)) {
      for (const variable of images) {
        if (env[variable] === undefined) issue(variable, 'is required to back up the images');
      }
    }
    if (env.BACKUP_S3_ENDPOINT === env.S3_ENDPOINT && env.BACKUP_S3_BUCKET === env.S3_BUCKET) {
      issue('BACKUP_S3_BUCKET', 'must not be the bucket of the live images');
    }
    if (!isProductionLike(env.APP_ENV)) return;
    for (const variable of ['BACKUP_S3_ENDPOINT', 'S3_ENDPOINT'] as const) {
      if (env[variable]?.startsWith('https://') === false) {
        issue(variable, `must use https when APP_ENV=${env.APP_ENV}`);
      }
    }
    if (env.S3_BUCKET === undefined) {
      issue('S3_BUCKET', 'is required: the images are backed up too');
    }
  });

export interface BackupEnv {
  readonly appEnv: AppEnv;
  readonly backups: S3Settings;
  /** The live image bucket; undefined: only the database is backed up (development). */
  readonly images: S3Settings | undefined;
  /** age public key; only needed to WRITE a backup. */
  readonly ageRecipient: string | undefined;
  /** Called after a successful backup; undefined = nobody is told. */
  readonly heartbeatUrl: string | undefined;
}

/** Environment of `ops backup` and `ops restore`. Fails fast, never prints a value. */
export function loadBackupEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): BackupEnv {
  const parsed = backupSchema.safeParse(withoutEmpty(source));
  if (!parsed.success) {
    throw new EnvValidationError(
      parsed.error.issues.map((issue) => ({
        variable: String(issue.path[0] ?? 'environment'),
        message: describe(issue),
      })),
    );
  }
  const env = parsed.data;
  return Object.freeze({
    appEnv: env.APP_ENV,
    backups: Object.freeze({
      bucket: env.BACKUP_S3_BUCKET,
      region: env.BACKUP_S3_REGION,
      endpoint: env.BACKUP_S3_ENDPOINT,
      accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID,
      secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.BACKUP_S3_FORCE_PATH_STYLE,
    }),
    images:
      env.S3_BUCKET === undefined
        ? undefined
        : Object.freeze({
            bucket: env.S3_BUCKET,
            region: env.S3_REGION ?? '',
            endpoint: env.S3_ENDPOINT,
            accessKeyId: env.S3_ACCESS_KEY_ID ?? '',
            secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? '',
            forcePathStyle: env.S3_FORCE_PATH_STYLE,
          }),
    ageRecipient: env.BACKUP_AGE_RECIPIENT,
    heartbeatUrl: env.BACKUP_HEARTBEAT_URL,
  });
}
