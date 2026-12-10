import type { ErrorContext, ErrorReporter } from '@tableflow/shared/error-reporting';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTestApp,
  createVenue,
  setupAgent,
} from './support/harness.ts';

/**
 * Unexpected errors reach the error reporter (Sentry when configured, A-174)
 * with the route pattern and the request id; expected outcomes (validation,
 * not found, conflicts, forbidden) never do.
 */

class RecordingReporter implements ErrorReporter {
  readonly reports: { error: unknown; context: ErrorContext | undefined }[] = [];
  report(error: unknown, context?: ErrorContext): void {
    this.reports.push({ error, context });
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
}

const reporter = new RecordingReporter();
let t: TestApp;
let a: VenueWithUsers;
let admin: supertest.Agent;

beforeAll(async () => {
  t = await createTestApp({ database: 'error_reporting', errorReporter: reporter });
  a = await createVenue(t, 'Errors');
  // Tables are the platform's to make since A-213.
  admin = await setupAgent(t);
});

afterAll(async () => {
  await t.close();
});

describe('error reporting', () => {
  it('reports an unhandled error once, with the route pattern and request id only', async () => {
    reporter.reports.length = 0;
    t.storage.failNextPut = true;
    const response = await admin
      .post(`${API}/venues/${a.venueId}/tables`)
      .set(browser)
      .send({ number: 'Broken', capacity: 2 });
    expect(response.status).toBe(500);
    expect(reporter.reports).toHaveLength(1);
    const [report] = reporter.reports;
    expect(report?.error).toBeInstanceOf(Error);
    expect(report?.context).toEqual({
      kind: 'unhandled_error',
      requestId: response.body.error.request_id,
      route: '/api/v1/venues/:venueId/tables',
    });
    // The pattern, not the venue id of the URL.
    expect(JSON.stringify(report?.context)).not.toContain(a.venueId);
  });

  it('passes a browser error on, named as the web app, without who sent it (A-217)', async () => {
    reporter.reports.length = 0;
    const body = {
      name: 'TypeError',
      message: 'x is undefined',
      stack: 'TypeError: x is undefined\n    at f (https://app/_next/static/a.js:1:2)',
      page: '/t/[token]',
    };
    const sent = await t.request().post(`${API}/client-errors`).set(browser).send(body);
    expect(sent.status).toBe(204);
    expect(reporter.reports).toHaveLength(1);
    expect(reporter.reports[0]?.error).toMatchObject({ name: 'TypeError', stack: body.stack });
    expect(reporter.reports[0]?.context).toEqual({
      service: 'tableflow-web',
      kind: 'browser_error',
      route: '/t/[token]',
    });
  });

  it('refuses a browser error with anything else in it, or from another site', async () => {
    reporter.reports.length = 0;
    const body = { name: 'Error', message: 'x', page: '/menu' };
    const post = (value: object, headers: Record<string, string> = browser) =>
      t.request().post(`${API}/client-errors`).set(headers).send(value);
    expect((await post({ ...body, userId: 'x' })).status).toBe(422);
    expect((await post({ ...body, page: '/t/dGFibGUtdG9rZW4' })).status).toBe(422);
    expect((await post({ ...body, message: 'x'.repeat(1001) })).status).toBe(422);
    expect((await post(body, { Origin: 'https://evil.example' })).status).toBe(403);
    expect(reporter.reports).toHaveLength(0);
  });

  it('does not report expected outcomes', async () => {
    reporter.reports.length = 0;
    const outcomes = await Promise.all([
      admin.post(`${API}/venues/${a.venueId}/tables`).set(browser).send({ number: '' }),
      admin.get(`${API}/venues/${a.venueId}/tables/00000000-0000-7000-8000-000000000000`),
      t.request().get(`${API}/auth/me`),
      t.request().get(`${API}/no-such-route`),
      t.request().post(`${API}/auth/login`).set('Origin', 'https://evil.example').send({}),
    ]);
    expect(outcomes.map((response) => response.status)).toEqual([422, 404, 401, 404, 403]);
    expect(reporter.reports).toHaveLength(0);
  });
});
