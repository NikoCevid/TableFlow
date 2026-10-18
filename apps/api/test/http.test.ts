import { Writable } from 'node:stream';
import { IMAGE_UPLOAD } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { HTTP_TIMEOUTS, createApp } from '../src/app.factory.ts';
import { createLogger } from '../src/infra/logging/logger.ts';
import { InMemoryEmailProvider } from '../src/infra/email/in-memory-email-provider.ts';
import { MemoryRateLimiter } from '../src/infra/rate-limit/memory-rate-limiter.ts';
import supertest from 'supertest';
import {
  API,
  PASSWORD,
  type TestApp,
  type VenueWithUsers,
  WEB_ORIGIN,
  browser,
  createTestApp,
  createVenue,
  signIn,
} from './support/harness.ts';

let t: TestApp;
let venue: VenueWithUsers;

beforeAll(async () => {
  t = await createTestApp({ database: 'http' });
  venue = await createVenue(t, 'A');
});

afterAll(async () => {
  await t.close();
});

describe('error envelope', () => {
  it('an unknown route answers 404 in the standard shape', async () => {
    const response = await t.request().get(`${API}/does/not/exist`);
    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Not found.',
        details: {},
        request_id: response.headers['x-request-id'],
      },
    });
  });

  it('a path outside the API prefix is 404 as well', async () => {
    for (const path of [
      '/',
      '/auth/login',
      '/api',
      '/api/v2/health',
      '/.env',
      '/api/v1/../../etc/passwd',
    ]) {
      const response = await t.request().get(path);
      expect(response.status, path).toBe(404);
      expect(response.body.error.code, path).toBe('NOT_FOUND');
    }
  });

  it('a wrong method on an existing path is not an internal error', async () => {
    const response = await t.request().delete(`${API}/auth/login`).set(browser);
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
  });

  it('every error carries the request id that is also in the response header', async () => {
    const responses = await Promise.all([
      t.request().get(`${API}/auth/me`),
      t.request().post(`${API}/auth/login`).set(browser).send({}),
      t.request().get(`${API}/venues/not-a-uuid`),
    ]);
    const ids = responses.map((response) => {
      expect(response.body.error.request_id).toBe(response.headers['x-request-id']);
      return response.body.error.request_id as string;
    });
    expect(new Set(ids).size).toBe(3);
  });

  it('never exposes a stack trace, a file path, SQL or a library name', async () => {
    const probes = [
      t.request().get(`${API}/venues/${"'".repeat(3)}`),
      t
        .request()
        .post(`${API}/auth/login`)
        .set(browser)
        .set('Content-Type', 'application/json')
        .send('{bad json'),
      t
        .request()
        .post(`${API}/auth/login`)
        .set(browser)
        .send({ email: 'a@example.test', password: 'x'.repeat(5000) }),
      t
        .request()
        .post(`${API}/auth/password/reset`)
        .set(browser)
        .send({ token: 'x', newPassword: 'y' }),
    ];
    for (const response of await Promise.all(probes)) {
      const text = JSON.stringify(response.body);
      expect(text).not.toMatch(
        /\bat \S+ \(|node_modules|\.ts:\d+|prisma|postgres|SELECT |syntax error|ZodError|stack/i,
      );
    }
  });
});

describe('request id', () => {
  it('generates a UUIDv7 when none is supplied', async () => {
    const response = await t.request().get(`${API}/health`);
    expect(response.headers['x-request-id']).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('keeps a well-formed inbound id', async () => {
    const response = await t
      .request()
      .get(`${API}/health`)
      .set('X-Request-Id', 'edge-proxy_2026.10.06-abc123');
    expect(response.headers['x-request-id']).toBe('edge-proxy_2026.10.06-abc123');
  });

  it.each([
    'short',
    'has spaces in it',
    'a'.repeat(200),
    'line\r\nbreak-injection',
    '<script>alert(1)</script>',
    '../../etc/passwd',
  ])('replaces the unacceptable inbound id %j', async (value) => {
    const response = await t
      .request()
      .get(`${API}/health`)
      .set('X-Request-Id', value.replace(/[\r\n]/g, ' '));
    expect(response.headers['x-request-id']).not.toBe(value);
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('security headers', () => {
  it('sends a locked-down header set on every API response', async () => {
    for (const response of [
      await t.request().get(`${API}/health`),
      await t.request().get(`${API}/auth/me`),
      await t.request().get(`${API}/nope`),
    ]) {
      expect(response.headers['content-security-policy']).toBe(
        "default-src 'none';frame-ancestors 'none';base-uri 'none';form-action 'none'",
      );
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-frame-options']).toBe('DENY');
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      expect(response.headers['cross-origin-resource-policy']).toBe('same-site');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['x-powered-by']).toBeUndefined();
      // Not over HTTPS in this environment: HSTS is sent only in staging and production.
      expect(response.headers['strict-transport-security']).toBeUndefined();
    }
  });

  it('slow clients cannot hold connections forever (server timeouts)', () => {
    const server = t.app.getHttpServer() as Server;
    expect(server.headersTimeout).toBe(HTTP_TIMEOUTS.headersMs);
    expect(server.requestTimeout).toBe(HTTP_TIMEOUTS.requestMs);
    expect(server.keepAliveTimeout).toBe(HTTP_TIMEOUTS.keepAliveMs);
    expect(HTTP_TIMEOUTS.headersMs).toBeLessThan(HTTP_TIMEOUTS.requestMs);
    // The largest image through the API must fit at a slow mobile upload speed.
    const slowBitsPerSecond = 300_000;
    expect((IMAGE_UPLOAD.maxBytes * 8 * 1000) / slowBitsPerSecond).toBeLessThan(
      HTTP_TIMEOUTS.requestMs,
    );
    // Longer than a load balancer's usual idle timeout (60 s): the balancer closes first.
    expect(HTTP_TIMEOUTS.keepAliveMs).toBeGreaterThan(60_000);
  });

  it('responses that carry a session are never cacheable', async () => {
    const response = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: venue.waiter.email, password: PASSWORD });
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
  });
});

describe('CORS: exactly one origin, with credentials', () => {
  it('the web origin may read responses and send credentials', async () => {
    const response = await t.request().get(`${API}/health`).set('Origin', WEB_ORIGIN);
    expect(response.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(response.headers.vary).toMatch(/Origin/);
  });

  it.each([
    'https://evil.example',
    'http://localhost:3001',
    'https://localhost:3000',
    'null',
    `${WEB_ORIGIN}.evil.example`,
    'http://LOCALHOST:3000',
  ])('the origin %s gets no CORS headers (never reflected, never a wildcard)', async (origin) => {
    const response = await t.request().get(`${API}/health`).set('Origin', origin);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('answers a preflight from the web origin with the allowed methods and headers', async () => {
    const response = await t
      .request()
      .options(`${API}/auth/login`)
      .set('Origin', WEB_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type');
    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect(response.headers['access-control-allow-methods']).toBe('GET, POST, PUT, PATCH, DELETE');
    expect(response.headers['access-control-allow-headers']).toContain('content-type');
    expect(response.headers['access-control-allow-headers']).toContain('idempotency-key');
  });

  it('a preflight from another origin is answered without any permission', async () => {
    const response = await t
      .request()
      .options(`${API}/auth/login`)
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.headers['access-control-allow-methods']).toBeUndefined();
  });

  it('error responses are readable by the web origin too', async () => {
    const response = await t
      .request()
      .post(`${API}/auth/login`)
      .set('Origin', WEB_ORIGIN)
      .set('Content-Type', 'application/json')
      .send('{bad');
    expect(response.status).toBe(400);
    expect(response.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
  });
});

describe('request bodies', () => {
  it('only JSON is parsed: an HTML form post carries no usable body', async () => {
    const response = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .type('form')
      .send({ email: venue.waiter.email, password: PASSWORD });
    expect(response.status).toBe(422);
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('text/plain JSON (the classic CSRF trick) is not parsed either', async () => {
    const response = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .set('Content-Type', 'text/plain')
      .send(JSON.stringify({ email: venue.waiter.email, password: PASSWORD }));
    expect(response.status).toBe(422);
  });

  it('refuses a body larger than 100 kB with 413', async () => {
    const response = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: 'a@example.test', password: 'x', padding: 'p'.repeat(200_000) });
    expect(response.status).toBe(413);
    expect(response.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { reason: 'body_too_large' },
    });
  });

  it('JSON that is not an object is rejected', async () => {
    for (const body of ['"a string"', '123', 'null', '[]']) {
      const response = await t
        .request()
        .post(`${API}/auth/login`)
        .set(browser)
        .set('Content-Type', 'application/json')
        .send(body);
      expect([400, 422], body).toContain(response.status);
    }
  });

  it('prototype pollution keys are just unknown fields', async () => {
    const response = await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .set('Content-Type', 'application/json')
      .send(
        '{"email":"a@example.test","password":"x","__proto__":{"isPlatformAdmin":true},"constructor":{"prototype":{"x":1}}}',
      );
    expect(response.status).toBe(422);
    expect(({} as Record<string, unknown>).isPlatformAdmin).toBeUndefined();
  });
});

describe('logging', () => {
  it('logs one structured line per request with the route pattern, and no secret', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });
    const app = await createApp({
      env: { ...t.env, logLevel: 'info' },
      prisma: t.prisma,
      redis: null,
      clock: t.clock,
      emailProvider: new InMemoryEmailProvider(),
      rateLimiter: new MemoryRateLimiter(t.clock),
      logger: createLogger('info', sink),
    });
    await app.listen(0, '127.0.0.1');
    try {
      const agent = supertest.agent(await app.getUrl());
      const secretPassword = 'Sup3r-Secret-Passw0rd-Value';
      await agent
        .post(`${API}/auth/login`)
        .set(browser)
        .send({ email: venue.owner.email, password: secretPassword });
      const login = await agent
        .post(`${API}/auth/login`)
        .set(browser)
        .send({ email: venue.owner.email, password: PASSWORD });
      const cookie = (login.headers['set-cookie'] as unknown as string[])[0] ?? '';
      const token = /tf_session=([^;]+)/.exec(cookie)?.[1] ?? '';
      await agent.get(`${API}/venues/${venue.venueId}/members?search=${secretPassword}`);
      await agent.get(`${API}/venues/${venue.venueId}`);

      const entries = lines
        .join('')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const requests = entries.filter((entry) => entry.msg === 'request');
      expect(requests.map((entry) => [entry.method, entry.route, entry.status])).toEqual([
        ['POST', '/api/v1/auth/login', 401],
        ['POST', '/api/v1/auth/login', 200],
        ['GET', '/api/v1/venues/:venueId/members', 200],
        ['GET', '/api/v1/venues/:venueId', 200],
      ]);
      const last = requests.at(-1) ?? {};
      expect(last).toMatchObject({
        user_id: venue.owner.id,
        venue_id: venue.venueId,
        level: 'info',
        service: 'api',
      });
      expect(typeof last.duration_ms).toBe('number');
      expect(typeof last.request_id).toBe('string');

      const everything = lines.join('');
      expect(token).toHaveLength(43);
      for (const secret of [
        secretPassword,
        PASSWORD,
        token,
        venue.owner.email,
        'tf_session',
        '127.0.0.1',
      ]) {
        expect(everything, `log must not contain ${secret}`).not.toContain(secret);
      }
    } finally {
      await app.close();
    }
  });

  it('redacts secrets even when code logs an object that contains them', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });
    const logger = createLogger('info', sink);
    logger.info(
      {
        password: 'p1-secret',
        body: {
          newPassword: 'p2-secret',
          currentPassword: 'p3-secret',
          token: 't-secret',
          code: '123456',
          recoveryCode: 'ABCDE-FGHJK',
        },
        req: { headers: { cookie: 'tf_session=c-secret', authorization: 'Bearer a-secret' } },
        env: {
          ipHashSecret: 'i-secret',
          mfaEncryptionKey: 'k-secret',
          databaseUrl: 'postgresql://u:d-secret@h/db',
        },
        user: { passwordHash: 'h-secret', secretEncrypted: 'e-secret' },
        harmless: 'visible',
      },
      'probe',
    );
    const text = lines.join('');
    expect(text).toContain('visible');
    expect(text).toContain('[REDACTED]');
    expect(text).not.toMatch(/-secret|123456|ABCDE-FGHJK/);
  });
});

describe('sign-in from the browser', () => {
  it('the whole flow works with only the headers a browser sends', async () => {
    const agent = await signIn(t, venue.manager.email);
    const me = await agent.get(`${API}/auth/me`).set('Origin', WEB_ORIGIN);
    expect(me.status).toBe(200);
    expect(me.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect((await agent.post(`${API}/auth/logout`).set(browser)).status).toBe(204);
  });
});
