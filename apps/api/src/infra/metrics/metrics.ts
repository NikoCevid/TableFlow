import { type Server, createServer } from 'node:http';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';

/**
 * Prometheus metrics of the API (phase 13, A-173). Served on their own port
 * (METRICS_PORT, internal network only: never through the public load
 * balancer). Labels are bounded sets (route PATTERNS, status codes, error
 * codes, audit action names): never ids, addresses or user input.
 *
 * Alert rules on these names: infrastructure/observability/alerts.yml (a test
 * checks that every metric an alert uses exists).
 */
export class ApiMetrics {
  readonly registry = new Registry();

  readonly httpDuration = new Histogram({
    name: 'tableflow_http_request_duration_seconds',
    help: 'API request duration by method, route pattern and status',
    labelNames: ['method', 'route', 'status'] as const,
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [this.registry],
  });

  readonly ordersCreated = new Counter({
    name: 'tableflow_orders_created_total',
    help: 'Guest orders accepted (an idempotent replay is not counted again)',
    registers: [this.registry],
  });

  readonly orderCreateFailures = new Counter({
    name: 'tableflow_order_create_failures_total',
    help: 'Guest orders refused or failed, by error code',
    labelNames: ['code'] as const,
    registers: [this.registry],
  });

  readonly orderTransitions = new Counter({
    name: 'tableflow_order_transitions_total',
    help: 'Order status changes made by staff, by target status',
    labelNames: ['to'] as const,
    registers: [this.registry],
  });

  readonly rateLimiterErrors = new Counter({
    name: 'tableflow_rate_limiter_errors_total',
    help: 'Rate limiter unavailable (Redis): guest routes fail closed, staff routes open',
    labelNames: ['mode'] as const,
    registers: [this.registry],
  });

  readonly securityEvents = new Counter({
    name: 'tableflow_security_events_total',
    help: 'Authentication events written to the audit log, by action',
    labelNames: ['action'] as const,
    registers: [this.registry],
  });

  readonly backgroundFailures = new Counter({
    name: 'tableflow_background_task_failures_total',
    help: 'In-process background tasks that failed (e.g. a mail not delivered)',
    labelNames: ['task'] as const,
    registers: [this.registry],
  });

  private realtimeCounts: (() => Readonly<Record<'staff' | 'guest', number>>) | undefined;

  readonly realtimeConnections = new Gauge({
    name: 'tableflow_realtime_connections',
    help: 'Open realtime connections of this instance, by namespace',
    labelNames: ['namespace'] as const,
    registers: [this.registry],
    // Counted when scraped: no bookkeeping that could drift.
    collect: () => {
      const counts = this.realtimeCounts?.();
      if (counts === undefined) return;
      this.realtimeConnections.set({ namespace: 'staff' }, counts.staff);
      this.realtimeConnections.set({ namespace: 'guest' }, counts.guest);
    },
  });

  /** The realtime gateway tells how to count its open connections. */
  countRealtimeWith(counts: () => Readonly<Record<'staff' | 'guest', number>>): void {
    this.realtimeCounts = counts;
  }

  readonly realtimeRefused = new Counter({
    name: 'tableflow_realtime_refused_total',
    help: 'Realtime handshakes refused, by reason code',
    labelNames: ['code'] as const,
    registers: [this.registry],
  });

  constructor() {
    collectDefaultMetrics({ register: this.registry, prefix: 'tableflow_api_' });
  }
}

/** The /metrics endpoint on its own port. Nothing else is served there. */
export function startMetricsServer(registry: Registry, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) => {
        res.writeHead(200, { 'content-type': registry.contentType, 'cache-control': 'no-store' });
        res.end(body);
      },
      () => {
        res.writeHead(500).end();
      },
    );
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      resolve(server);
    });
  });
}
