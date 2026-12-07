import type { ErrorReporter } from '@tableflow/shared/error-reporting';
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
import {
  ARGON2ID_PARAMS,
  GUEST_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  TOTP,
  uuidv7,
} from '@tableflow/shared';
import type { Role } from '@tableflow/types';
import * as OTPAuth from 'otpauth';
import sharp from 'sharp';
import supertest from 'supertest';
import { afterAll, beforeAll } from 'vitest';
import { createApp } from '../../src/app.factory.ts';
import type { Clock } from '../../src/common/clock.ts';
import { BackgroundTasks } from '../../src/infra/background-tasks.service.ts';
import { InMemoryEmailProvider } from '../../src/infra/email/in-memory-email-provider.ts';
import { type AppLogger, createLogger } from '../../src/infra/logging/logger.ts';
import { MemoryRateLimiter } from '../../src/infra/rate-limit/memory-rate-limiter.ts';
import { InMemoryStorageProvider } from '../../src/infra/storage/in-memory-storage-provider.ts';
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
  /** Replaces the silent logger (e.g. one that writes to a buffer the test inspects). */
  readonly logger?: AppLogger;
  /** Receives unexpected errors (default: none). */
  readonly errorReporter?: ErrorReporter;
  /**
   * Use the real Redis at REDIS_URL (Socket.IO Redis adapter, as in
   * production). Default: no Redis (in-memory adapter).
   */
  readonly realRedis?: boolean;
  /**
   * With realRedis: the production rate limiter (Redis), instead of the
   * in-memory one. Guest rules then fail closed when Redis is down.
   */
  readonly productionRateLimiter?: boolean;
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
  readonly storage: InMemoryStorageProvider;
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
    STORAGE_PROVIDER: 'memory',
    ...options.env,
  });

  const clock = new TestClock();
  const emails = new InMemoryEmailProvider();
  const storage = new InMemoryStorageProvider();
  const limiter = new MemoryRateLimiter(clock);
  const prisma = createPrismaClient({ connectionString: db.appUrl, maxConnections: 10 });

  const app = await createApp({
    env,
    prisma,
    redis: options.realRedis === true ? undefined : null,
    clock,
    emailProvider: emails,
    storageProvider: storage,
    rateLimiter:
      options.productionRateLimiter === true && options.realRedis === true
        ? undefined
        : (options.rateLimiter ?? limiter),
    rateLimits: { ...RELAXED_LIMITS, ...options.rateLimits },
    logger: options.logger ?? createLogger('silent'),
    ...(options.errorReporter === undefined ? {} : { errorReporter: options.errorReporter }),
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
    storage,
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

/**
 * An app of its own for the tests of the current `describe`, started and closed in
 * its hooks. Not inside a test: under the whole suite, starting and closing an app
 * takes up to 25 s (measured), the test itself a second or two, and a test has 30 s.
 */
export function appInHooks(options: TestAppOptions): () => TestApp {
  let app: TestApp | undefined;
  beforeAll(async () => {
    app = await createTestApp(options);
  });
  afterAll(async () => {
    await app?.close();
  });
  return () => {
    if (app === undefined) throw new Error('appInHooks: the app is not started yet');
    return app;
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
  readonly waiter: TestUser;
  /** A second waiter of the venue (A-213: MANAGER and KITCHEN are gone). */
  readonly secondWaiter: TestUser;
  /**
   * A platform administrator, who sets this venue up (A-213: the menu, tables
   * and QR codes, staff and settings are the platform's alone). Never a member.
   */
  readonly platform: TestUser;
}

/**
 * A complete venue whose owner and two waiters can sign in with PASSWORD, and
 * a platform administrator (no second factor in tests unless asked for).
 */
export async function createVenue(t: TestApp, label: string): Promise<VenueWithUsers> {
  const fixture = await createVenueFixture(t.db.owner, label);
  const slug = label.toLowerCase();
  for (const userId of [fixture.ownerUserId, fixture.secondWaiterUserId, fixture.waiterUserId]) {
    await giveCredentials(t, userId);
  }
  const platform = await createUser(t, `platform-${slug}@example.test`, 'Platforma', {
    platformAdmin: true,
  });
  return {
    ...fixture,
    owner: { id: fixture.ownerUserId, email: `owner-${slug}@example.test` },
    waiter: { id: fixture.waiterUserId, email: `waiter-${slug}@example.test` },
    secondWaiter: { id: fixture.secondWaiterUserId, email: `waiter2-${slug}@example.test` },
    platform,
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
  role: Role | readonly Role[],
): Promise<string> {
  const id = uuidv7();
  // One role or several (A-213 B16); the database keeps `role` in step.
  const roles = typeof role === 'string' ? [role] : [...role];
  await t.db.owner.query(
    `INSERT INTO venue_members (id, venue_id, user_id, roles) VALUES ($1, $2, $3, $4::member_role[])`,
    [id, venueId, userId, roles],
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

/** The raw guest cookie value of a response that set one. */
export function guestCookieOf(response: supertest.Response): string | undefined {
  const header = response.headers['set-cookie'] as string[] | string | undefined;
  const cookies = Array.isArray(header) ? header : header === undefined ? [] : [header];
  const cookie = cookies.find((value) => value.startsWith(`${GUEST_COOKIE_NAME}=`));
  return cookie?.split(';')[0]?.slice(GUEST_COOKIE_NAME.length + 1);
}

export interface CreatedTable {
  readonly id: string;
  readonly number: string;
  readonly version: number;
  readonly qrCodeId: string;
  /** The URL the QR code encodes. Returned once by the API. */
  readonly url: string;
  /** The token inside that URL: what a guest's phone sends after scanning. */
  readonly token: string;
}

let tableCounter = 0;

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

const sampleImages = new Map<string, Promise<Buffer>>();

/** A small real image (cached per format and size). */
export function sampleImage(
  format: 'jpeg' | 'png' | 'webp' = 'jpeg',
  width = 320,
  height = 240,
): Promise<Buffer> {
  const key = `${format}:${String(width)}x${String(height)}`;
  let image = sampleImages.get(key);
  if (image === undefined) {
    image = sharp({ create: { width, height, channels: 3, background: { r: 120, g: 80, b: 40 } } })
      .toFormat(format)
      .toBuffer();
    sampleImages.set(key, image);
  }
  return image;
}

export const IMAGE_TYPE = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
} as const;

export interface UploadedImage {
  readonly id: string;
  readonly contentPath: string;
}

/**
 * Uploads an image the way the admin UI does (announce, send the bytes,
 * complete) and returns the READY image. Fails the test if any step fails.
 */
export async function uploadImage(
  agent: supertest.Agent,
  venueId: string,
  bytes?: Buffer,
  contentType: string = IMAGE_TYPE.jpeg,
): Promise<UploadedImage> {
  const body = bytes ?? (await sampleImage());
  const announced = await agent
    .post(`${API}/venues/${venueId}/media`)
    .set(browser)
    .send({ contentType, sizeBytes: body.length });
  if (announced.status !== 201) {
    throw new Error(`announce failed: ${announced.status} ${JSON.stringify(announced.body)}`);
  }
  const { media, upload } = announced.body as {
    media: { id: string };
    upload: { url: string; headers: Record<string, string> };
  };
  const sent = await agent.put(upload.url).set(browser).set(upload.headers).send(body);
  if (sent.status !== 204) {
    throw new Error(`upload failed: ${sent.status} ${JSON.stringify(sent.body)}`);
  }
  const completed = await agent
    .post(`${API}/venues/${venueId}/media/${media.id}/complete`)
    .set(browser);
  if (completed.status !== 200) {
    throw new Error(`complete failed: ${completed.status} ${JSON.stringify(completed.body)}`);
  }
  return completed.body as UploadedImage;
}

// ---------------------------------------------------------------------------
// Guests and orders
// ---------------------------------------------------------------------------

export interface SeatedGuest {
  readonly agent: supertest.Agent;
  readonly table: CreatedTable;
}

const setupAgents = new WeakMap<TestApp, Promise<{ email: string; agent: supertest.Agent }>>();
let setupCounter = 0;

/**
 * A platform administrator of this app: tables, QR codes and the menu are set
 * up by the platform since A-213, so a test that only needs a table to exist
 * creates it as this one. Created once per app; signed in again when a test
 * moved the clock past its session.
 */
export async function setupAgent(t: TestApp): Promise<supertest.Agent> {
  let entry = setupAgents.get(t);
  if (entry === undefined) {
    setupCounter += 1;
    const email = `platform-setup-${String(setupCounter)}@example.test`;
    entry = createUser(t, email, 'Postavljanje', { platformAdmin: true }).then(async () => ({
      email,
      agent: await signIn(t, email),
    }));
    setupAgents.set(t, entry);
  }
  const { email, agent } = await entry;
  if ((await agent.get(`${API}/auth/me`)).status === 200) return agent;
  const fresh = await signIn(t, email);
  setupAgents.set(t, Promise.resolve({ email, agent: fresh }));
  return fresh;
}

/**
 * A new table of the venue (set up by the platform, `setupAgent`) with a guest
 * seated at it (a scanned code, a guest cookie).
 */
export async function seatGuest(
  t: TestApp,
  venueId: string,
  table?: CreatedTable,
): Promise<SeatedGuest> {
  const at = table ?? (await createTable(await setupAgent(t), venueId));
  const agent = t.request();
  const scanned = await scan(t, at.token, agent);
  if (scanned.status !== 201 && scanned.status !== 200) {
    throw new Error(`scan failed: ${scanned.status} ${JSON.stringify(scanned.body)}`);
  }
  return { agent, table: at };
}

export interface OrderLineInput {
  readonly productId: string;
  readonly quantity: number;
  readonly modifierIds?: readonly string[];
  /** The guest's note on this line (A-201 part 2). */
  readonly note?: string;
}

/** POST /guest/orders as the web app sends it (a fresh Idempotency-Key unless one is given). */
export function placeOrder(
  guest: supertest.Agent,
  body: { items: readonly OrderLineInput[]; expectedTotal: number; guestNote?: string },
  idempotencyKey: string = uuidv7(),
) {
  return guest
    .post(`${API}/guest/orders`)
    .set(browser)
    .set('Idempotency-Key', idempotencyKey)
    .send(body);
}

/** The token a QR URL carries (`<origin>/t/<token>`). */
export function tokenOfQrUrl(url: string): string {
  const token = url.split('/t/')[1];
  if (token === undefined) throw new Error('Not a QR URL');
  return token;
}

/** Creates a table through the API (as `agent`) and returns it with its QR token. */
export async function createTable(
  agent: supertest.Agent,
  venueId: string,
  body: Record<string, unknown> = {},
): Promise<CreatedTable> {
  tableCounter += 1;
  const response = await agent
    .post(`${API}/venues/${venueId}/tables`)
    .set(browser)
    .send({ number: `T${String(tableCounter)}`, ...body });
  if (response.status !== 201) {
    throw new Error(`createTable failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  const { table, qrCode } = response.body as {
    table: { id: string; number: string; version: number };
    qrCode: { id: string; url: string };
  };
  return {
    id: table.id,
    number: table.number,
    version: table.version,
    qrCodeId: qrCode.id,
    url: qrCode.url,
    token: tokenOfQrUrl(qrCode.url),
  };
}

/** The ETag of a successful GET. (Error responses carry an unrelated, auto-generated one.) */
const etagOf = async (agent: supertest.Agent, url: string) => {
  const response = await agent.get(url);
  return response.status === 200
    ? (response.headers as Record<string, string | undefined>).etag
    : undefined;
};

/**
 * Rotates a table's QR code as someone who has just looked at it: sends the
 * ETag of a fresh GET .../qr in If-Match (or `ifMatch` when given).
 */
export async function rotateQr(
  agent: supertest.Agent,
  venueId: string,
  tableId: string,
  body: Record<string, unknown> = {},
  ifMatch?: string,
) {
  const url = `${API}/venues/${venueId}/tables/${tableId}/qr`;
  return agent
    .post(`${url}/rotate`)
    .set(browser)
    .set('If-Match', ifMatch ?? (await etagOf(agent, url)) ?? '"none"')
    .send(body);
}

/** Revokes a table's QR codes, with the ETag of a fresh GET .../qr unless `ifMatch` is given. */
export async function revokeQr(
  agent: supertest.Agent,
  venueId: string,
  tableId: string,
  ifMatch?: string,
) {
  const url = `${API}/venues/${venueId}/tables/${tableId}/qr`;
  return agent
    .delete(url)
    .set(browser)
    .set('If-Match', ifMatch ?? (await etagOf(agent, url)) ?? '"none"');
}

/** Deletes a table, with the ETag of a fresh GET unless `ifMatch` is given. */
export async function deleteTable(
  agent: supertest.Agent,
  venueId: string,
  tableId: string,
  ifMatch?: string,
) {
  const url = `${API}/venues/${venueId}/tables/${tableId}`;
  return agent
    .delete(url)
    .set(browser)
    .set('If-Match', ifMatch ?? (await etagOf(agent, url)) ?? '"0"');
}

/** What a guest's browser does after scanning: posts the token. `agent` keeps the guest cookie. */
export function scan(t: TestApp, token: string, agent: supertest.Agent = t.request()) {
  return agent.post(`${API}/guest/sessions`).set(browser).send({ token });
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
  // The last mail WITH a token: a security notification (A-204) may come after it.
  const message = t.emails.sent.findLast(
    (sent) => sent.to === address && sent.kind !== 'security_notice',
  );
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
 * Resolves once `atLeast` statements in the test database are waiting for a lock.
 * Lets a test hold a row lock, start a request, and act at the exact moment the
 * request is parked between its read and its write.
 */
export async function waitForBlockedStatement(
  t: TestApp,
  atLeast = 1,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await t.db.owner.query<{ n: string }>(
      // pg_locks, not pg_stat_activity.wait_event: the latter is hidden for
      // sessions of another role (the application connects as the runtime role).
      `SELECT count(*) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE NOT l.granted AND a.datname = current_database()`,
    );
    if (Number(result.rows[0]?.n) >= atLeast) return;
    if (Date.now() > deadline) throw new Error('No statement started waiting for a lock');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function expectedIpHash(ip: string): string {
  return createHmac('sha256', IP_HASH_SECRET).update(ip).digest('hex');
}

/**
 * Pauses or resumes QR ordering on one table through its narrow route
 * (`PUT .../ordering`, A-212 B): since A-213 the rest of a table is the
 * platform's, the pause is the waiter's and the owner's.
 */
export async function setTableOrdering(
  agent: supertest.Agent,
  venueId: string,
  tableId: string,
  orderingEnabled: boolean,
) {
  const path = `${API}/venues/${venueId}/tables/${tableId}`;
  const etag = (await agent.get(path)).headers.etag ?? '';
  return agent.put(`${path}/ordering`).set(browser).set('If-Match', etag).send({ orderingEnabled });
}
