import { type Server, createServer } from 'node:http';

export interface HealthChecks {
  readonly postgres: () => Promise<void>;
  readonly redis: () => Promise<void>;
}

/**
 * Liveness (`/health`: the process runs) and readiness (`/ready`: PostgreSQL
 * and Redis answer) for the container platform. Nothing else is served.
 */
export function startHealthServer(port: number, checks: HealthChecks): Promise<Server> {
  const server = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') {
      reply(405, { status: 'method_not_allowed' });
      return;
    }
    if (req.url === '/health') {
      reply(200, { status: 'ok' });
      return;
    }
    if (req.url === '/ready') {
      const run = async (check: () => Promise<void>) => {
        try {
          await check();
          return 'ok' as const;
        } catch {
          return 'failed' as const;
        }
      };
      void Promise.all([run(checks.postgres), run(checks.redis)]).then(([postgres, redis]) => {
        const ok = postgres === 'ok' && redis === 'ok';
        reply(ok ? 200 : 503, { status: ok ? 'ok' : 'unavailable', checks: { postgres, redis } });
      });
      return;
    }
    reply(404, { status: 'not_found' });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      resolve(server);
    });
  });
}
