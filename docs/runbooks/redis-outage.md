# Runbook: Redis unavailable

Alerts: `TableflowRedisUnreachable` (page), `TableflowRateLimiterFailing`
(page), `TableflowOutboxRelayFailing` (ticket).

Redis is **not** a source of truth (rate-limit counters, Socket.IO fan-out,
the maintenance job queue). Nothing in it has to be restored; everything is
rebuilt from PostgreSQL. But while it is down the product is degraded:

| Part                                  | Behaviour while Redis is down                                                                                                                                                     |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Guest scan, menu, ordering            | **refused** (`RATE_LIMITED`, `Retry-After: 30`): guest rate limits fail closed by design, so a photographed QR code cannot be used to flood a venue while limits are not enforced |
| Staff sign-in                         | works: auth limits fail open; the database lockout (10 failures → 15 min) still protects accounts                                                                                 |
| Board (orders, transitions)           | works over REST; realtime pushes stop, the board polls every 15 s and shows "not connected"                                                                                       |
| Realtime events                       | stay in `outbox_events` (relay retries with backoff) and are published when Redis is back; clients catch up via `GET /venues/:id/events?after=`                                   |
| Escalation, cleanup, analytics rollup | paused (BullMQ); resume on their own                                                                                                                                              |
| `/api/v1/ready`                       | **fails** (`redis: fail`). If the platform routes traffic by readiness, it takes every API replica out: then staff cannot reach the API either. See "Readiness" below.            |

## On the production server (A-217)

Redis is the container `redis`. `docker compose -p tableflow-production ps redis`,
then its log, then `docker compose -p tableflow-production restart redis`. It starts
again by itself after a crash, with its append-only file. If the file is
damaged, it may be emptied: stop `redis`, remove the volume
`tableflow-production_redis-data`, `bash deploy.sh`. Full memory (192 MB):
`redis-cli info memory` in the container; raise `maxmemory` in `redis-start.sh` and
`mem_limit` in `compose.yml` together.

## Now

1. Venues: guests cannot order by QR. Tell them to take orders the old way
   (runbooks/venue-fallback.md) until it is back.
2. Provider console: instance state, memory (`used_memory` vs `maxmemory`),
   failover, maintenance, TLS certificate, password rotation.
3. `maxmemory-policy` must be `noeviction` (BullMQ requirement). If Redis is
   up but refusing writes with `OOM command not allowed`, memory is full:
   grow the instance; then look for what grew (`INFO keyspace`, BullMQ
   completed/failed sets; `removeOnComplete` keeps them bounded).

## Readiness

Routing traffic by `/api/v1/ready` makes a Redis outage a full API outage.
Decided for production (Q-20, A-217): the first one. Caddy never asks
`/ready`; `deploy.sh` and the outside monitor do.

- **Recommended for the pilot**: the load balancer routes by
  `/api/v1/health` (liveness) and `/api/v1/ready` gates only rollouts. Staff
  keep the board during a Redis outage; guests are still refused (fail closed).
- Route by `/ready`: simpler, but staff lose the board too. (The images'
  own `HEALTHCHECK` uses `/health`; what routes traffic is the platform's
  setting.)

## When Redis is back

- `tableflow_rate_limiter_errors_total` stops rising, `/ready` is `ok`.
- `tableflow_outbox_pending` drops to 0 within seconds (relay backlog).
- Boards reconnect and catch up (no action by staff; a page reload helps an
  old tablet).
- Rate-limit counters start from zero: harmless.
- Tell the venues QR ordering works again.
