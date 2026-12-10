# Runbook: incident response

For every alert in `infrastructure/observability/alerts.yml` that does not
have a more specific runbook. Severity `page` = act now (venues are open and
guests or staff are affected); `ticket` = look at it within the working day.

On the production server (A-217) the alarms come from the outside monitor:
start with "When it rings" in [DEPLOYMENT.md, section 9](../DEPLOYMENT.md#9-monitoring-and-alerts).

## First five minutes

1. **Is a venue affected right now?** Venues are open in the evening and at
   night (the business day ends at 05:00). If orders cannot be placed or are
   not seen on the board, tell the affected venues to switch to the
   fallback (runbooks/venue-fallback.md) **before** debugging. A venue never
   waits for us.
2. Open the dashboards: API 5xx rate and latency per route,
   `tableflow_orders_created_total`, `tableflow_order_create_failures_total`,
   `tableflow_outbox_pending` / `_oldest_age_seconds`,
   `tableflow_worker_dependency_up`, `/api/v1/ready` of every replica.
3. Note the start time and the alert in the incident log (a shared document:
   time, what was seen, what was done). Times in UTC.

## By alert

| Alert                                                         | Meaning                                                                     | First checks                                                                                                                                                                                                                                         |
| ------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TableflowApiDown`                                            | no API replica answers the scrape                                           | container platform: crash loop? last deploy? `docker logs`/platform logs for `unhandled error`, env validation (`Invalid environment configuration:` with the variable names) on start                                                               |
| `TableflowWorkerDown`                                         | the worker is not scraped                                                   | same as above for `worker`. While it is down: no realtime events (boards fall back to polling every 15 s), no cleanup (the board still shows "Čeka N min" and rings by itself). Orders still work.                                                   |
| `TableflowOrderCreationErrors`                                | guests try to order and get errors (5xx or `CONFLICT` busy)                 | API log `unhandled error` with the `request_id`; PostgreSQL load (locks, connections: runbooks/postgres-outage.md); the error tracker (Sentry, if configured)                                                                                        |
| `TableflowApiErrorRate`                                       | more than 2 % of requests answer 5xx                                        | which routes (`route` label); a recent deploy → roll back (runbooks/deploy.md); PostgreSQL or Redis down → their runbooks                                                                                                                            |
| `TableflowApiSlow`                                            | p95 latency above the threshold                                             | PostgreSQL slow queries / connections; CPU of the API; Redis latency                                                                                                                                                                                 |
| `TableflowOutboxBacklog`                                      | committed events are not being published                                    | worker up? `tableflow_outbox_relay_failures_total` rising → Redis (runbooks/redis-outage.md). Nothing is lost: events stay in `outbox_events` and are published when the relay recovers; boards and guests catch up over REST.                       |
| `TableflowMaintenanceDeadLetters`                             | a maintenance job (cleanup, reconcile, analytics) failed after its retries  | worker log `maintenance job failed for good` (`job`), the error tracker. Jobs are idempotent: once the cause is fixed the next scheduled run does the work.                                                                                          |
| `TableflowMaintenanceJobFailing`                              | a maintenance job failed 3 times in a row (`job` label), e.g. `redactNotes` | worker log `maintenance job failed several times in a row` (`job`). For `redactNotes`: notes older than `ORDER_NOTE_RETENTION_DAYS` are kept longer than promised (GDPR, A-201), so fix the cause the same day. Idempotent: the next run catches up. |
| `TableflowSignInFailures`                                     | unusual number of failed sign-ins                                           | credential stuffing? `tableflow_security_events_total{action="auth.login_failed"}`, `audit_logs` (`auth.login_failed`, IP only as HMAC). Accounts lock after 10 failures for 15 min; rate limits are per IP and per e-mail. Consider a WAF rule.     |
| `TableflowMailNotDelivered`                                   | background mail (password reset, invitations) fails                         | API log `background task failed` with `task`; SMTP provider status page; credentials (`SMTP_USER`/`SMTP_PASSWORD`) rotated?                                                                                                                          |
| `TableflowOrdersNotAccepted`, `TableflowOrderWaitingVeryLong` | orders wait unaccepted (MANUAL mode)                                        | runbooks/venue-fallback.md: usually a tablet that is asleep or offline, not an outage. Call the venue.                                                                                                                                               |

## Finding one request

Every response carries `x-request-id` (and the error body `request_id`).
Search the API logs for it: one line per request (method, route pattern,
status, duration, user id, venue id) plus any error line with the same id.
Logs never contain passwords, tokens, cookies, TOTP secrets or e-mail
addresses (pino redaction); do not add them while debugging.

## Fixing

- **Never** edit the production database by hand. A data fix is a reviewed
  SQL script run through the `ops` image as the owner, with an `audit_logs`
  row explaining it; prefer a forward migration.
- Roll back a bad release by deploying the previous images
  (runbooks/deploy.md). Migrations are backwards compatible.
- Secrets that may have leaked: runbooks/secrets-rotation.md.

## After

- Tell the affected venues it is over and whether anything needs their
  attention (e.g. orders placed during the outage that were never accepted:
  they are visible on the board; cancel the ones that were served the old way).
- Write a short post-mortem within a week: timeline, cause, impact (venues,
  minutes, orders), what is changed so it does not happen again. No blame.
- **Personal data breach?** If personal data may have been exposed (staff
  e-mails, names), the venue (controller) must be told without undue delay so
  it can meet its notification duty (GDPR Art. 33: 72 hours to the
  supervisory authority). EXTERNAL VALIDATION REQUIRED: the exact duties and
  contacts belong in the DPA (docs/PRIVACY.md).
