import type { AddressInfo } from 'node:net';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  insertOrder,
} from '@tableflow/database/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerDb } from '../src/db.ts';
import { startHealthServer } from '../src/health.ts';
import { WorkerMetrics } from '../src/metrics.ts';

/**
 * Worker metrics (phase 13, A-173): the numbers the alerts watch, read from
 * the database through the worker role when scraped, counts only.
 */

let db: TestDatabase;
let workerDb: WorkerDb;
let venue: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('worker_metrics');
  workerDb = new WorkerDb(db.workerUrl);
  venue = await createVenueFixture(db.owner, 'WM');
});

afterAll(async () => {
  await workerDb.close();
  await db.drop();
});

const value = (text: string, name: string) => {
  const line = text.split('\n').find((entry) => entry.startsWith(`${name} `));
  return line === undefined ? undefined : Number(line.split(' ')[1]);
};

describe('worker metrics', () => {
  it('report overdue orders, the outbox backlog, paused venues and pending analytics days', async () => {
    await db.owner.query('UPDATE venues SET unacknowledged_alert_seconds = 10 WHERE id = $1', [
      venue.venueId,
    ]);
    await insertOrder(db.owner, venue, { ageSeconds: 120 });
    await insertOrder(db.owner, venue, { ageSeconds: 1 });
    await db.owner.query(
      `INSERT INTO outbox_events (id, venue_id, seq, type, aggregate_type, aggregate_id, payload, created_at)
       VALUES (tf_uuidv7(), $1, next_venue_event_seq($1), 'order.created', 'order', tf_uuidv7(), '{}', now() - interval '90 seconds')`,
      [venue.venueId],
    );
    await db.owner.query('UPDATE venues SET ordering_enabled = false WHERE id = $1', [
      venue.venueId,
    ]);

    const metrics = new WorkerMetrics(workerDb, () => undefined);
    metrics.published.inc(3);
    const text = await metrics.registry.metrics();
    expect(value(text, 'tableflow_orders_unacknowledged_overdue')).toBe(1);
    expect(
      value(text, 'tableflow_orders_unacknowledged_oldest_age_seconds'),
    ).toBeGreaterThanOrEqual(119);
    expect(value(text, 'tableflow_outbox_pending')).toBe(1);
    expect(value(text, 'tableflow_outbox_oldest_age_seconds')).toBeGreaterThanOrEqual(89);
    expect(value(text, 'tableflow_venues_ordering_paused')).toBe(1);
    expect(value(text, 'tableflow_analytics_days_pending')).toBeGreaterThanOrEqual(1);
    expect(value(text, 'tableflow_outbox_published_total')).toBe(3);
    expect(text).toContain('tableflow_worker_dependency_up{dependency="postgres"} 1');
    // Nothing tenant-specific in the output.
    expect(text).not.toContain(venue.venueId);
  });

  it('say so when the database cannot be read, instead of failing the scrape', async () => {
    const broken = new WorkerDb('postgresql://tableflow_worker:wrong@127.0.0.1:1/none');
    try {
      const text = await new WorkerMetrics(broken, () => undefined).registry.metrics();
      expect(text).toContain('tableflow_worker_dependency_up{dependency="postgres"} 0');
    } finally {
      await broken.close();
    }
  });

  it('are served at /metrics on the health port', async () => {
    const metrics = new WorkerMetrics(workerDb, () => undefined);
    const server = await startHealthServer(
      0,
      { postgres: () => workerDb.ping(), redis: () => Promise.resolve() },
      metrics.registry,
    );
    try {
      const { port } = server.address() as AddressInfo;
      const scraped = await fetch(`http://127.0.0.1:${String(port)}/metrics`);
      expect(scraped.status).toBe(200);
      expect(await scraped.text()).toContain('tableflow_outbox_pending');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
