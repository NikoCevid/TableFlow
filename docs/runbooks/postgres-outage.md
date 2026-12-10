# Runbook: PostgreSQL unavailable or degraded

Alerts: `TableflowDatabaseUnreachable` (page), often together with
`TableflowApiErrorRate`, `TableflowOrderCreationErrors`, `TableflowApiSlow`.

PostgreSQL is the only source of truth. While it is down **nothing works**:
no scan, no menu, no order, no board, no sign-in. `/api/v1/ready` fails, so
the platform takes replicas out of rotation; `/api/v1/health` (liveness)
stays up so they are not restarted in a loop. Nothing is lost that was
committed: an order is either fully written (items, history, outbox event,
audit) or not at all.

## On Supabase (A-217)

- <https://status.supabase.com>, then the project's dashboard: paused, restarting, disk full?
- `connection refused` or a timeout from the server only: the network
  restrictions (has the server's address changed?).
- `password authentication failed` after a restore in Supabase's dashboard: its
  backups do not carry our roles' passwords. `bash provision-roles.sh`.
- `MaxClientsInSessionMode` or `too many connections`: somebody uses port 5432 of the pooler
  for the application; api and worker belong on 6543.
- The project is lost: [restore.md](restore.md), B.

## Now

1. Tell the venues to use the fallback (runbooks/venue-fallback.md).
2. Provider status page / console: instance state, failover in progress,
   storage full, maintenance.
3. `tableflow_worker_dependency_up{dependency="postgres"}` and the API
   `/api/v1/ready` body (`postgres: fail`) confirm it is the database, not the
   network between a service and it.

## Common causes

| Symptom                                               | Likely cause                                     | Action                                                                                                                                                                                                                  |
| ----------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| connections refused, provider shows failover          | managed failover (primary lost)                  | wait (usually 1–2 min); the services reconnect on their own (pg pool)                                                                                                                                                   |
| `too many connections` / `remaining connection slots` | pool sizes × replicas above the server limit     | lower replicas or pool size, or put PgBouncer (transaction mode) in front; the tenant context is transaction-local (`set_config(..., true)`), as transaction pooling requires; load-test PgBouncer before relying on it |
| `could not extend file` / disk full                   | storage full                                     | grow storage in the console; find what grew (`outbox_events`, `audit_logs`, `guest_sessions`): retention jobs running? (`TableflowMaintenanceDeadLetters`)                                                              |
| slow, `CONFLICT` with `busy_try_again` from the API   | lock contention, long transaction, missing index | `SELECT pid, state, wait_event, now()-xact_start, left(query, 80) FROM pg_stat_activity ORDER BY xact_start;` as owner; cancel a runaway query with `pg_cancel_backend(pid)`                                            |
| authentication failed for `tableflow_app`/`_worker`   | rotated password not deployed                    | update the secret and roll the service (runbooks/secrets-rotation.md)                                                                                                                                                   |

## Data damaged or lost

Only then: restore from point-in-time recovery (runbooks/restore.md), to a
**new** instance, verify it with `ops verify`, then point the services at it.
Never restore over the live instance. Orders taken by the venues on paper in
the meantime stay on paper (the venue's cash register is the fiscal system
anyway); nothing has to be typed back in.

## After

- Check `tableflow_outbox_pending` falls to zero (the relay publishes what
  was committed before the outage).
- Venues: unaccepted orders from before the outage are on the board; staff
  cancel what was handled the old way.
- Post-mortem (runbooks/incident.md).
