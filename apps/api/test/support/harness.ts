import { createHmac } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { hash } from '@node-rs/argon2';
import { type Env, loadEnv } from '@tableflow/config';
import { type PrismaClient, createPrismaClient } from '@tableflow/database';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
} from '@tableflow/database/testing';
import { ARGON2ID_PARAMS, SESSION_COOKIE_NAME, TOTP, uuidv7 } from '@tableflow/shared';
import type { Role } from '@tableflow/types';
import * as OTPAuth from 'otpauth';
import supertest from 'supertest';
import { createApp } from '../../src/app.factory.ts';
import type { Clock } from '../../src/common/clock.ts';
import { BackgroundTasks } from '../../src/infra/background-tasks.service.ts';
import { InMemoryEmailProvider } from '../../src/infra/email/in-memory-email-provider.ts';
import { createLogger } from '../../src/infra/logging/logger.ts';
import { MemoryRateLimiter } from '../../src/infra/rate-limit/memory-rate-limiter.ts';
import {
  DEFAULT_RATE_LIMITS,
  type RateLimiter,
  type RateLimits,
} from '../../src/infra/rate-limit/rate-limiter.ts';
import { ARGON2ID } from '../../src/modules/auth/password.service.ts';

export const WEB_ORIGIN = 'http://localhost:3000';
export const API = '/api/v1';
export const PASSWORD = 'correct-horse-battery-staple';

const MFA_KEY = Buffer.alloc(32, 9).toString('base64');
const IP_HASH_SECRET = 'test-ip-hash-secret-0123456789abcdef-0123456789';

/** A clock tests can move forward. It never goes back, and starts at the real time. */
export class TestClock implements Clock {
  private offsetMs = 0;

  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }

  advance(milliseconds: number): void {
    if (milliseconds < 0) throw new Error('The test clock only moves forward');
    this.offsetMs += milliseconds;
  }

  advanceMinutes(minutes: number): void {
    this.advance(minutes * 60_000);
  }
}

export interface TestAppOptions {
  /** Database name suffix; unique per test file and different from packages/database suites. */
  readonly database: string;
  /** Default false: most suites are not about MFA. The MFA suite turns it on. */
  readonly mfaEnforcement?: boolean;
  readonly rateLimits?: Partial<RateLimits>;
  /** Replaces the in-memory limiter (e.g. one that always fails). */
  readonly rateLimiter?: RateLimiter;
  readonly env?: Record<string, string>;
}

/** Limits high enough that a suite never trips one by accident; rate-limit tests lower them. */
const RELAXED_LIMITS: RateLimits = Object.fromEntries(
  Object.keys(DEFAULT_RATE_LIMITS).map((key) => [key, { limit: 10_000, windowSeconds: 60 }]),
) as unknown as RateLimits;

export interface TestApp {
  readonly app: INestApplication;
  readonly db: TestDatabase;
  readonly env: Env;
  readonly prisma: PrismaClient;
  readonly emails: InMemoryEmailProvider;
  readonly limiter: MemoryRateLimiter;
  readonly clock: TestClock;
  readonly baseUrl: string;
  /** A new supertest client (no cookies). */
  request(): supertest.Agent;
  /** Waits for queued background work (mail, password reset requests). */
  drain(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Starts the REAL application (same factory as main.ts) against a freshly
 * migrated database, as the runtime database role, with an in-memory email
 * provider and rate limiter.
 */
export async function createTestApp(options: TestAppOptions): Promise<TestApp> {
  const db = await createTestDatabase(`api_${options.database}`);
  const env = loadEnv({
    APP_ENV: 'test',
    DATABASE_URL: db.appUrl,
    REDIS_URL: 'redis://127.0.0.1:6379',
    WEB_ORIGIN,
    LOG_LEVEL: 'silent',
    IP_HASH_SECRET,
    MFA_ENCRYPTION_KEY: MFA_KEY,
    MFA_ENFORCEMENT: String(options.mfaEnforcement ?? false),
    EMAIL_PROVIDER: 'memory',
    ...options.env,
  });

  const clock = new TestClock();
  const emails = new InMemoryEmailProvider();
  const limiter = new MemoryRateLimiter(clock);
  const prisma = createPrismaClient({ connectionString: db.appUrl, maxConnections: 10 });

  const app = await createApp({
    env,
    prisma,
    redis: null,
    clock,
    emailProvider: emails,
    rateLimiter: options.rateLimiter ?? limiter,
    rateLimits: { ...RELAXED_LIMITS, ...options.rateLimits },
    logger: createLogger('silent'),
  });

  // Listen once on an ephemeral loopback port; every agent talks to that URL.
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();

  return {
    app,
    db,
    env,
    prisma,
    emails,
    limiter,
    clock,
    baseUrl,
    request: () => supertest.agent(baseUrl),
    drain: () => app.get(BackgroundTasks).drain(),
    async close() {
      await app.close();
      await prisma.$disconnect();
      await db.drop();
    },
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let passwordHashPromise: Promise<string> | undefined;

/** Argon2id hash of PASSWORD with the production parameters, computed once per test file. */
export function passwordHash(): Promise<string> {
  passwordHashPromise ??= hash(PASSWORD, { algorithm: ARGON2ID, ...ARGON2ID_PARAMS });
  return passwordHashPromise;
}

export interface TestUser {
  readonly id: string;
  readonly email: string;
}

/** Gives an existing user the test password. */
export async function giveCredentials(t: TestApp, userId: string): Promise<void> {
  await t.db.owner.query(
    `INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, await passwordHash()],
  );
}

export interface VenueWithUsers extends VenueFixture {
  readonly owner: TestUser;
  readonly manager: TestUser;
  readonly waiter: TestUser;
  readonly kitchen: TestUser;
  readonly kitchenMemberId: string;
}

/** A complete venue whose owner, manager, waiter and kitchen user can all sign in with PASSWORD. */
export async function createVenue(t: TestApp, label: string): Promise<VenueWithUsers> {
  const fixture = await createVenueFixture(t.db.owner, label);
  const slug = label.toLowerCase();
  const kitchen = await createUser(t, `kitchen-${slug}@example.test`, 'Kitchen');
  const kitchenMemberId = await addMember(t, fixture.venueId, kitchen.id, 'KITCHEN');
  for (const userId of [fixture.ownerUserId, fixture.managerUserId, fixture.waiterUserId]) {
    await giveCredentials(t, userId);
  }
  return {
    ...fixture,
    owner: { id: fixture.ownerUserId, email: `owner-${slug}@example.test` },
    manager: { id: fixture.managerUserId, email: `manager-${slug}@example.test` },
    waiter: { id: fixture.waiterUserId, email: `waiter-${slug}@example.test` },
    kitchen,
    kitchenMemberId,
  };
}

/** A user with credentials and no memberships. */
export async function createUser(
  t: TestApp,
  email: string,
  name = 'Test User',
  options: { platformAdmin?: boolean } = {},
): Promise<TestUser> {
  const id = uuidv7();
  await t.db.owner.query(
    `INSERT INTO users (id, email, name, is_platform_admin) VALUES ($1, $2, $3, $4)`,
    [id, email, name, options.platformAdmin ?? false],
  );
  await giveCredentials(t, id);
  return { id, email };
}

export async function addMember(
  t: TestApp,
  venueId: string,
  userId: string,
  role: Role,
): Promise<string> {
  const id = uuidv7();
  await t.db.owner.query(
    `INSERT INTO venue_members (id, venue_id, user_id, role) VALUES ($1, $2, $3, $4)`,
    [id, venueId, userId, role],
  );
  return id;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

/** Headers a browser sends from the web app: needed for state-changing requests. */
export const browser = { Origin: WEB_ORIGIN } as const;

/** Signs in and returns an agent that carries the session cookie. Fails the test if login fails. */
export async function signIn(
  t: TestApp,
  email: string,
  password = PASSWORD,
): Promise<supertest.Agent> {
  const agent = t.request();
  const response = await agent.post(`${API}/auth/login`).set(browser).send({ email, password });
  if (response.status !== 200) {
    throw new Error(`signIn(${email}) failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return agent;
}

/** The raw session cookie value of the last response that set one. */
export function sessionCookieOf(response: supertest.Response): string | undefined {
  const header = response.headers['set-cookie'] as string[] | string | undefined;
  const cookies = Array.isArray(header) ? header : header === undefined ? [] : [header];
  const cookie = cookies.find((value) => value.startsWith(`${SESSION_COOKIE_NAME}=`));
  return cookie?.split(';')[0]?.slice(SESSION_COOKIE_NAME.length + 1);
}

export function setCookieHeader(response: supertest.Response): string {
  const header = response.headers['set-cookie'] as string[] | string | undefined;
  return (Array.isArray(header) ? header : [header ?? '']).join('\n');
}

/** A valid TOTP code for a base32 secret at the test clock's current time (optionally shifted by steps). */
export function totpCode(t: TestApp, secretBase32: string, stepOffset = 0): string {
  return new OTPAuth.TOTP({
    algorithm: TOTP.algorithm,
    digits: TOTP.digits,
    period: TOTP.periodSeconds,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  }).generate({ timestamp: t.clock.now().getTime() + stepOffset * TOTP.periodSeconds * 1000 });
}

/** Extracts the token from the `#token=` fragment of the last mail sent to `address`. */
export function tokenFromLastEmail(t: TestApp, address: string): string {
  const message = t.emails.lastTo(address);
  const match = message === undefined ? null : /#token=([A-Za-z0-9_-]{43})/.exec(message.text);
  if (match?.[1] === undefined) throw new Error(`No mail with a token was sent to ${address}`);
  return match[1];
}

export async function auditActions(
  t: TestApp,
  where = 'true',
  params: unknown[] = [],
): Promise<string[]> {
  const result = await t.db.owner.query<{ action: string }>(
    `SELECT action FROM audit_logs WHERE ${where} ORDER BY created_at, id`,
    params,
  );
  return result.rows.map((row) => row.action);
}

/**
 * Resolves once some statement in the test database is waiting for a lock.
 * Lets a test hold a row lock, start a request, and act at the exact moment the
 * request is parked between its read and its write.
 */
export async function waitForBlockedStatement(t: TestApp, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await t.db.owner.query<{ n: string }>(
      // pg_locks, not pg_stat_activity.wait_event: the latter is hidden for
      // sessions of another role (the application connects as the runtime role).
      `SELECT count(*) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE NOT l.granted AND a.datname = current_database()`,
    );
    if (result.rows[0]?.n !== '0') return;
    if (Date.now() > deadline) throw new Error('No statement started waiting for a lock');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function expectedIpHash(ip: string): string {
  return createHmac('sha256', IP_HASH_SECRET).update(ip).digest('hex');
}
