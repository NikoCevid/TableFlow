import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { METRICS } from '../src/common/tokens.ts';
import { type ApiMetrics, startMetricsServer } from '../src/infra/metrics/metrics.ts';
import {
  API,
  type TestApp,
  type VenueWithUsers,
  browser,
  createTestApp,
  createVenue,
  placeOrder,
  seatGuest,
  signIn,
} from './support/harness.ts';

/**
 * Prometheus metrics of the API (phase 13, A-173): the numbers the alerts
 * are built on move with real traffic, and labels never carry an id, an
 * address or user input.
 */

let t: TestApp;
let a: VenueWithUsers;
let metrics: ApiMetrics;

beforeAll(async () => {
  t = await createTestApp({ database: 'metrics' });
  a = await createVenue(t, 'Metrics');
  metrics = t.app.get<ApiMetrics>(METRICS);
});

afterAll(async () => {
  await t.close();
});

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

describe('API metrics', () => {
  it('count orders, refusals, transitions, sign-in failures and request durations by pattern', async () => {
    const manager = await signIn(t, a.manager.email);
    const guest = await seatGuest(t, manager, a.venueId);
    const placed = await placeOrder(guest.agent, {
      items: [{ productId: a.secondProductId, quantity: 1 }],
      expectedTotal: 320,
    });
    expect(placed.status).toBe(201);
    const stale = await placeOrder(guest.agent, {
      items: [{ productId: a.secondProductId, quantity: 1 }],
      expectedTotal: 1,
    });
    expect(stale.body.error.code).toBe('PRICE_CHANGED');
    const confirmed = await manager
      .post(`${API}/venues/${a.venueId}/orders/${String(placed.body.id)}/transitions`)
      .set(browser)
      .set('If-Match', '"0"')
      .send({ to: 'CONFIRMED' });
    expect(confirmed.status).toBe(200);
    await t
      .request()
      .post(`${API}/auth/login`)
      .set(browser)
      .send({ email: 'nobody@example.test', password: 'wrong-password-123' });

    const text = await metrics.registry.metrics();
    expect(text).toMatch(/^tableflow_orders_created_total 1$/m);
    expect(text).toMatch(/^tableflow_order_create_failures_total\{code="PRICE_CHANGED"\} 1$/m);
    expect(text).toMatch(/^tableflow_order_transitions_total\{to="CONFIRMED"\} 1$/m);
    expect(text).toMatch(/^tableflow_security_events_total\{action="auth\.login_failed"\} 1$/m);
    expect(text).toMatch(
      /^tableflow_http_request_duration_seconds_count\{method="POST",route="\/api\/v1\/guest\/orders",status="201"\} 1$/m,
    );
    expect(text).toContain(
      'route="/api/v1/venues/:venueId/orders/:orderId/transitions",status="200"',
    );
    // Node.js process metrics come along (memory, event loop lag).
    expect(text).toContain('tableflow_api_nodejs_eventloop_lag_seconds');
    // No id, address or e-mail in any label.
    expect(text).not.toMatch(UUID);
    expect(text).not.toContain('nobody@example.test');
  });

  it('are served on their own port at /metrics only', async () => {
    const server = await startMetricsServer(metrics.registry, 0);
    try {
      const { port } = server.address() as AddressInfo;
      const scraped = await fetch(`http://127.0.0.1:${String(port)}/metrics`);
      expect(scraped.status).toBe(200);
      expect(scraped.headers.get('content-type')).toContain('text/plain');
      expect(await scraped.text()).toContain('tableflow_orders_created_total');
      expect((await fetch(`http://127.0.0.1:${String(port)}/`)).status).toBe(404);
      expect(
        (await fetch(`http://127.0.0.1:${String(port)}/metrics`, { method: 'POST' })).status,
      ).toBe(404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    // The public API does not serve them.
    expect((await t.request().get('/metrics')).status).toBe(404);
  });
});
