import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API, type TestApp, createTestApp } from './support/harness.ts';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ database: 'health' });
});

afterAll(async () => {
  await t.close();
});

describe('health', () => {
  it('GET /health answers without touching any dependency', async () => {
    const response = await t.request().get(`${API}/health`);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
  });

  it('GET /ready reports each dependency; 503 when one is down (Redis is disabled in this app)', async () => {
    const response = await t.request().get(`${API}/ready`);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ status: 'unavailable', checks: { postgres: 'ok', redis: 'fail' } });
  });
});
