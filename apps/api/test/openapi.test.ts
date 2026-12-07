import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { INestApplication } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_PREFIX, createApp } from '../src/app.factory.ts';
import { listRoutes } from '../src/common/security/route-catalog.ts';
import { InMemoryEmailProvider } from '../src/infra/email/in-memory-email-provider.ts';
import { createLogger } from '../src/infra/logging/logger.ts';
import { MemoryRateLimiter } from '../src/infra/rate-limit/memory-rate-limiter.ts';
import { exportOpenApiJson } from '../src/openapi/export.ts';
import {
  API,
  PASSWORD,
  type TestApp,
  browser,
  createTestApp,
  createUser,
  setCookieHeader,
} from './support/harness.ts';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ database: 'openapi' });
});

afterAll(async () => {
  await t.close();
});

/** Starts a second application on the same database with a modified environment. */
async function appWith(env: Env): Promise<{ app: INestApplication; agent: supertest.Agent }> {
  const app = await createApp({
    env,
    prisma: t.prisma,
    redis: null,
    clock: t.clock,
    emailProvider: new InMemoryEmailProvider(),
    rateLimiter: new MemoryRateLimiter(t.clock),
    logger: createLogger('silent'),
  });
  await app.listen(0, '127.0.0.1');
  return { app, agent: supertest.agent(await app.getUrl()) };
}

interface OpenApiDocument {
  openapi: string;
  info: { title: string };
  paths: Record<
    string,
    Record<
      string,
      {
        summary?: string;
        tags?: string[];
        requestBody?: unknown;
        responses: Record<string, unknown>;
      }
    >
  >;
  components?: { securitySchemes?: Record<string, unknown> };
}

describe('OpenAPI document', () => {
  let document: OpenApiDocument;

  beforeAll(async () => {
    const response = await t.request().get('/api/openapi.json');
    expect(response.status).toBe(200);
    document = response.body as OpenApiDocument;
  });

  it('is an OpenAPI 3 document describing cookie authentication', () => {
    expect(document.openapi).toMatch(/^3\./);
    expect(document.info.title).toBe('TableFlow API');
    expect(JSON.stringify(document.components?.securitySchemes)).toContain('tf_session');
  });

  it('contains every route the application registers, and nothing else', () => {
    const toOpenApi = (path: string) => `/${API_PREFIX}${path}`.replace(/:([A-Za-z]+)/g, '{$1}');
    const registered = listRoutes(t.app)
      .map((route) => `${route.method} ${toOpenApi(route.path)}`)
      .sort();
    const documented = Object.entries(document.paths)
      .flatMap(([path, methods]) =>
        Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
      )
      .sort();
    expect(documented).toEqual(registered);
    expect(documented.length).toBeGreaterThan(20);
  });

  it('every operation has a summary, a tag and at least one response', () => {
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const where = `${method.toUpperCase()} ${path}`;
        expect(operation.summary, where).toBeTruthy();
        expect(operation.tags?.length, where).toBeGreaterThan(0);
        expect(Object.keys(operation.responses).length, where).toBeGreaterThan(0);
      }
    }
  });

  it('request bodies are derived from the validating Zod schemas', () => {
    const login = document.paths[`/${API_PREFIX}/auth/login`]?.post;
    const schema = JSON.stringify(login?.requestBody);
    expect(schema).toContain('"email"');
    expect(schema).toContain('"password"');
    expect(schema).toContain('"required"');

    const invite = JSON.stringify(
      document.paths[`/${API_PREFIX}/venues/{venueId}/invitations`]?.post?.requestBody,
    );
    for (const role of ['OWNER', 'WAITER']) expect(invite).toContain(role);
    for (const role of ['MANAGER', 'KITCHEN']) expect(invite).not.toContain(role);

    const patchVenue = JSON.stringify(
      document.paths[`/${API_PREFIX}/venues/{venueId}`]?.patch?.requestBody,
    );
    expect(patchVenue).toContain('guestSessionTtlMinutes');
    expect(patchVenue).not.toContain('"status"');
  });

  it('documents the error responses with the standard envelope', () => {
    const login = document.paths[`/${API_PREFIX}/auth/login`]?.post;
    expect(Object.keys(login?.responses ?? {}).sort()).toEqual(['200', '401', '429']);
    expect(JSON.stringify(login?.responses['401'])).toContain('request_id');
  });

  it('serves Swagger UI outside production', async () => {
    const response = await t.request().get('/api/docs');
    expect([200, 301, 302]).toContain(response.status);
  });
});

describe('environment-dependent behaviour', () => {
  it('production does not expose the API documentation at all', async () => {
    const { app, agent } = await appWith({ ...t.env, appEnv: 'production' });
    try {
      for (const path of ['/api/docs', '/api/docs/', '/api/openapi.json', '/api/docs-json']) {
        const response = await agent.get(path);
        expect(response.status, path).toBe(404);
        expect(response.body.error.code).toBe('NOT_FOUND');
      }
      expect((await agent.get(`${API}/health`)).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('staging and production mark the session cookie Secure and send HSTS', async () => {
    const user = await createUser(t, 'secure-cookie@example.test');
    const origin = 'https://app.tableflow.example';
    const { app, agent } = await appWith({
      ...t.env,
      appEnv: 'staging',
      secureCookies: true,
      webOrigin: origin,
    });
    try {
      const response = await agent
        .post(`${API}/auth/login`)
        .set({ Origin: origin })
        .send({ email: user.email, password: PASSWORD });
      expect(response.status).toBe(200);
      const cookie = setCookieHeader(response);
      expect(cookie).toContain('Secure');
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Lax');
      expect(response.headers['strict-transport-security']).toBe(
        'max-age=31536000; includeSubDomains',
      );

      // The development origin is a foreign origin here.
      const foreign = await agent.post(`${API}/auth/logout`).set(browser);
      expect(foreign.status).toBe(403);
      expect(foreign.body.error.code).toBe('ORIGIN_REJECTED');
    } finally {
      await app.close();
    }
  });

  it('a configured cookie domain is applied when setting and when clearing the cookie', async () => {
    const user = await createUser(t, 'cookie-domain@example.test');
    const { app, agent } = await appWith({ ...t.env, cookieDomain: '.tableflow.example' });
    try {
      const login = await agent
        .post(`${API}/auth/login`)
        .set(browser)
        .send({ email: user.email, password: PASSWORD });
      expect(setCookieHeader(login)).toContain('Domain=.tableflow.example');
      const token = /tf_session=([^;]+)/.exec(setCookieHeader(login))?.[1] ?? '';
      const logout = await agent
        .post(`${API}/auth/logout`)
        .set(browser)
        .set('Cookie', `tf_session=${token}`);
      expect(logout.status).toBe(204);
      expect(setCookieHeader(logout)).toMatch(/tf_session=;.*Domain=\.tableflow\.example/);
    } finally {
      await app.close();
    }
  });
});

describe('the committed OpenAPI document (source of the web client)', () => {
  it('packages/api-client/openapi.json matches the application; run `pnpm api-client:generate` if not', async () => {
    const committed = readFileSync(
      fileURLToPath(new URL('../../../packages/api-client/openapi.json', import.meta.url)),
      'utf8',
    );
    expect(committed).toBe(await exportOpenApiJson());
  });

  it('documents every path parameter, If-Match and Idempotency-Key where a route needs them', async () => {
    const document = JSON.parse(await exportOpenApiJson()) as {
      paths: Record<string, Record<string, { parameters?: { name: string; in: string }[] }>>;
    };
    const transition =
      document.paths['/api/v1/venues/{venueId}/orders/{orderId}/transitions']?.post;
    expect(transition?.parameters?.map((p) => `${p.in}:${p.name}`).sort()).toEqual([
      'header:If-Match',
      'path:orderId',
      'path:venueId',
    ]);
    const place = document.paths['/api/v1/guest/orders']?.post;
    expect(place?.parameters?.map((p) => `${p.in}:${p.name}`)).toEqual(['header:Idempotency-Key']);
  });
});
