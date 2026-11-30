# Deployment

How TableFlow is packaged, provisioned and deployed (phase 12). The hosting
provider is **not chosen yet** (Q-18): everything here is provider-agnostic
and names what a provider must offer. Provider-specific infrastructure code
(Terraform or the provider's own manifests) is written once the choice is made.

Related: [ENVIRONMENT.md](ENVIRONMENT.md) (every variable),
[runbooks/deploy.md](runbooks/deploy.md), [runbooks/restore.md](runbooks/restore.md),
[SECURITY.md](SECURITY.md).

## Shape of a deployment

```
            browsers (guests, staff)                    EU region only (D-10)
                    |
        TLS load balancer / ingress  (HTTPS only, HSTS, WebSocket upgrade)
            |                         |
   app.<domain>                 api.<domain>        same site: SameSite=Lax cookies (A-114)
   web  (N replicas)            api (N replicas)  ---------+
   Next.js standalone           NestJS + Socket.IO          |
                                      |      |              |
                                      |      +--- Redis 7 (TLS, noeviction, persistence):
                                      |           rate limits, Socket.IO adapter, BullMQ
                                      |           NOT a source of truth
                                      |
                              PostgreSQL 16 (managed, TLS, PITR, private network)
                                      |
                              worker (1+ replicas): outbox relay, escalation,
                              cleanup, analytics (no inbound traffic)

   ops (one-off jobs): migrate | verify | restore-drill | bootstrap-platform-admin
                       | reencrypt-mfa | pseudonymize-user | export-user
   object storage: S3-compatible EU bucket, private (Q-11)
```

| Service | Image target                  | Listens on                                                  | Liveness             | Readiness                                | Secrets it receives                                                                                                                                      |
| ------- | ----------------------------- | ----------------------------------------------------------- | -------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| web     | `web` (built per environment) | `PORT` (3000)                                               | `GET /login`         | same                                     | none                                                                                                                                                     |
| api     | `api`                         | `API_PORT` (3001); `METRICS_PORT` internal                  | `GET /api/v1/health` | `GET /api/v1/ready` (PostgreSQL + Redis) | runtime DB URL, Redis URL, `IP_HASH_SECRET`, `IDEMPOTENCY_HASH_SECRET`, `MFA_ENCRYPTION_KEY`, S3 keys, SMTP password, optional `SENTRY_DSN`/OTLP headers |
| worker  | `worker`                      | `WORKER_HEALTH_PORT` (3002), internal only (`/metrics` too) | `GET /health`        | `GET /ready`                             | worker DB URL, Redis URL, optional `SENTRY_DSN`                                                                                                          |
| ops     | `ops`                         | nothing                                                     | -                    | -                                        | owner DB URL (only while a job runs)                                                                                                                     |

The owner role's URL is given to the `ops` job only, never to a long-running
service. The API holds the runtime role (`tableflow_app`, under RLS), the worker
the worker role (`tableflow_worker`, functions only).

## Images

One `Dockerfile`, four targets (`api`, `worker`, `web`, `ops`), all on one base
image written once (stage `node-base`): `node:22.23.3-bookworm-slim` pinned by
its digest. Dependabot proposes the next digest weekly. The `runtime` and
`ops` stages take every Debian fix of the build day (`apt-get upgrade`, A-180
addendum).

**Rule: deploy by digest, never rebuild to deploy.**

- `api`, `worker` and `ops` are deployed **only** by the digest of the image
  CI built, scanned and pushed. The `Images` run of the commit lists them under
  "Images to deploy" in its summary.
- Staging and production get the same digests. A rollback deploys the
  previous digests.
- No one builds these images again for a deployment. A rebuild takes another
  day's Debian packages, so it is another, unscanned image.
- **The web image** is the one built per environment (A-160). It is built
  once per environment and that exact image passes the same Trivy gate (HIGH
  and CRITICAL with a fix, `--ignore-unfixed`). It is then deployed by its
  digest and never built again for the same deployment.

Further:

- Built from the lockfile (`pnpm install --frozen-lockfile`), then packaged by
  `scripts/package-service.sh`: an esbuild bundle of the service with the
  workspace packages compiled in, next to a production-only, flat
  `node_modules` (`pnpm deploy --prod`), or the Next.js standalone server for
  the web app. **The same script produces `.artifacts/`, on which the whole
  e2e suite runs** (`pnpm --filter @tableflow/web e2e:artifacts`, also in CI),
  so what ships is what was tested.
- Run as the unprivileged `node` user; the files belong to root (read-only for
  the process). No `.env` and no secret in any image.
- `HEALTHCHECK` on each long-running image; `STOPSIGNAL SIGTERM` (the API and
  the worker shut down gracefully on it).
- The `api`, `worker` and `ops` images are the same for every environment.
  **The `web` image is built per environment**: `NEXT_PUBLIC_API_ORIGIN` (and
  `NEXT_PUBLIC_STORAGE_UPLOAD_ORIGIN` with S3) are compiled into the browser
  code (A-160).
- CI (`.github/workflows/images.yml`) builds all four, scans them with Trivy
  (fails on fixable HIGH/CRITICAL), boots them against throwaway
  PostgreSQL/Redis, migrates with the `ops` image and runs the smoke test.
  On `main`, after those checks, a separate job (the only one with package
  write access) builds `api`, `worker` and `ops`, scans exactly those images
  with the same gate, then pushes them to GHCR tagged with the commit and
  records their digests in the run's summary.
- Every Monday the same workflow builds and scans from `main` **without
  pushing**. A new finding with a fix turns that scheduled run red, and the
  fix is a Dependabot digest PR or a rebuild through a commit.

## What the provider must offer (Q-18)

| Need                                                                                                      | Why                                                                                                                       |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| EU region for everything (compute, database, Redis, storage, backups, logs)                               | D-10, GDPR (**EXTERNAL VALIDATION REQUIRED**: DPA, sub-processors)                                                        |
| Managed PostgreSQL **16**, TLS, private networking, an administrator with CREATEROLE and CREATEDB         | the role model (below)                                                                                                    |
| Point-in-time recovery, retention >= 7 days, encrypted backups in the EU, restore into a **new** instance | RPO/RTO (Q-05), restore drill                                                                                             |
| Managed Redis 7 compatible, TLS, `maxmemory-policy noeviction`, persistence (AOF or snapshots)            | BullMQ must not lose jobs to eviction                                                                                     |
| Containers with health checks, rolling deploys, one-off jobs, a secret store                              | the services and `ops` jobs above                                                                                         |
| Load balancer: TLS termination, HTTP to HTTPS redirect, WebSocket upgrade, idle timeout **below 65 s**    | the API keeps connections alive 65 s (`HTTP_TIMEOUTS`); a longer LB timeout causes 502s on reuse                          |
| Session affinity for `/api/v1/realtime/` when the API runs more than one replica                          | Socket.IO falls back to HTTP long-polling, whose requests must reach the same replica (WebSocket alone needs no affinity) |
| S3-compatible object storage in the EU                                                                    | images (Q-11); local storage on an ephemeral container would lose them                                                    |

## Provisioning a new environment (once)

1. **Network and TLS**: two host names on one registrable domain, e.g.
   `app.staging.<domain>` and `api.staging.<domain>` (Q-15). Certificates at
   the load balancer. Staging and production use **separate** projects or
   accounts, databases, Redis instances, buckets and secrets.
2. **PostgreSQL 16**: create the instance (private network only). As the
   provider's administrator, with generated passwords from the secret store:

   ```bash
   APP_ENV=staging \
   TABLEFLOW_OWNER_PASSWORD=... TABLEFLOW_APP_PASSWORD=... TABLEFLOW_WORKER_PASSWORD=... \
   PGHOST=... PGUSER=<admin> PGPASSWORD=... PGSSLMODE=verify-full \
     bash infrastructure/postgres/init/01-roles.sh
   ```

   In staging/production the script refuses short or default passwords,
   gives the owner role **no** CREATEDB, re-asserts every role attribute
   (fails if a role has SUPERUSER or BYPASSRLS) and lets only the three
   TableFlow roles connect to the database. It is idempotent and needs no
   superuser (tested against a non-superuser administrator, A-166).

3. **Redis**: TLS on, `maxmemory-policy noeviction`, persistence on, a password.
   `REDIS_URL=rediss://:<password>@<host>:<port>`.
4. **Secrets** (secret store, never in the image or the repository):

   | Secret                    | Generate                  | Note                                                                                       |
   | ------------------------- | ------------------------- | ------------------------------------------------------------------------------------------ |
   | three role passwords      | `openssl rand -hex 32`    | hex is safe inside a URL (base64's `/` and `+` would need percent-encoding)                |
   | `IP_HASH_SECRET`          | `openssl rand -hex 32`    | rotating it only resets rate-limit counters and IP correlation in the audit log            |
   | `IDEMPOTENCY_HASH_SECRET` | `openssl rand -hex 32`    | not the same as `IP_HASH_SECRET`; see runbooks/secrets-rotation.md before rotating (A-203) |
   | `MFA_ENCRYPTION_KEY`      | `openssl rand -base64 32` | rotate only as in runbooks/secrets-rotation.md; back up every key with the database        |
   | SMTP credentials          | provider                  | a submission user for the sender domain only (A-170)                                       |
   | S3 access key             | provider                  | a user limited to the one bucket                                                           |

5. **Migrate** (one-off job, `ops` image, owner URL):
   `ops migrate` runs `prisma migrate deploy` and then `ops verify`; it fails
   the job if a migration is missing, unknown or unfinished, if a runtime role
   has dangerous attributes, or if a tenant table lacks row level security.
6. **First platform administrator** (one-off, `ops` image, `WEB_ORIGIN` set):
   `ops bootstrap-platform-admin --email <e> --name "<name>" --link-file /secure/link`
   writes a one-time, 60-minute link to set the password (or `--print-link`
   from an interactive shell whose output is **not** collected into the job
   logs: the link is a credential until used). The second factor is enforced
   at the first sign-in. Nobody ever knows a password, and the action is
   audited (A-167). Open the link at once, then delete the file. Venues are
   then opened from the platform page.
7. **Deploy** api, worker and web (the web image built for this environment),
   then run the smoke test (below) and a restore drill
   ([runbooks/restore.md](runbooks/restore.md)) before anyone relies on it.

### Environment of the services

As in [ENVIRONMENT.md](ENVIRONMENT.md), with in staging/production:
`APP_ENV=staging|production`, `NODE_ENV=production`, DB URLs with
`sslmode=verify-full`, an absolute `STORAGE_LOCAL_DIR` if the local provider
is used at all (in an image the "repository root" is `/`), `REDIS_URL=rediss://...`, `WEB_ORIGIN=https://app...`,
`MFA_ENFORCEMENT=true`, `TRUST_PROXY_HOPS=<number of proxies in front of the
API, usually 1>`, `COOKIE_DOMAIN` unset, `STORAGE_PROVIDER=s3` with
`S3_*`. `LOG_LEVEL=info`. `EMAIL_PROVIDER=smtp` with `SMTP_*` and
`EMAIL_FROM` (A-170; `console` is refused).

### Observability (phase 13)

- **Metrics**: scrape the API on `METRICS_PORT` (e.g. 9464) and the worker on
  `WORKER_HEALTH_PORT` at `/metrics`, from the internal network only. Load
  `infrastructure/observability/alerts.yml` into Prometheus (or any
  compatible system: Grafana Cloud EU, VictoriaMetrics, ...); route
  `severity=page` to whoever is on call during opening hours (Q-21) and
  `severity=ticket` to e-mail. Every alert names its runbook.
- **Tracing** (optional): the API image starts with
  `node --import ./dist/telemetry.mjs`; set `OTEL_EXPORTER_OTLP_ENDPOINT`
  (https) and `OTEL_EXPORTER_OTLP_HEADERS` for an EU backend. Unset = off.
- **Error reports** (optional): `SENTRY_DSN` of an EU Sentry project on the
  API and the worker. Unset = off.
- **Routing**: decide whether the load balancer routes by `/health` or
  `/ready` (Q-20, runbooks/redis-outage.md).

## Every deployment

See [runbooks/deploy.md](runbooks/deploy.md). In short: migrations run as a
separate job **before** the new version rolls out and are always backwards
compatible with the version still running (expand/contract); a rollback
deploys the previous images and never migrates down.

## Smoke test

```bash
pnpm smoke --api https://api.staging.<domain> --web https://app.staging.<domain> [--production]
SMOKE_EMAIL=... SMOKE_PASSWORD=... pnpm smoke ...   # adds a sign-in/sign-out check
```

Health and readiness, error shape without stack, API and web security
headers, CORS only for the web origin, CSRF refusal, a fresh CSP nonce per
response, the API documentation off in production, and with credentials the
`__Host-` session cookie. Read-only except that one sign-in.

## Rehearsal (phase 12, without a provider)

Run in the development sandbox, because no provider exists yet:

- The packaged services (`.artifacts/`, exactly what the images contain) were
  started with `APP_ENV=staging` behind a local TLS terminator, against
  PostgreSQL with **verified** TLS (own CA, `sslmode=verify-full`,
  `sslrootcert`) and Redis over TLS (`NODE_EXTRA_CA_CERTS`). All three
  database roles were confirmed to connect over TLS (`pg_stat_ssl`).
- `ops verify`, `ops bootstrap-platform-admin` and `ops restore-drill` ran in
  staging mode over TLS.
- `pnpm smoke` passed 10/10, including the sign-in check.
- In a browser over HTTPS: a waiter signed in (cookie `__Host-tf_session`,
  Secure, HttpOnly, host-only), the board went live over WSS, a guest scanned
  a code (cookie `__Host-tf_guest`) and ordered, the waiter accepted and the
  guest saw it live; the bootstrapped administrator set the password through
  the link, enrolled TOTP and reached the platform page; the link then no
  longer worked; no CSP violation on any page.
- The role script ran in hardened mode against a separate PostgreSQL 16
  cluster as a non-superuser administrator (CREATEROLE, CREATEDB), twice;
  the migrations applied there as the owner role and `ops verify` passed.

**Not rehearsed** (no access from the sandbox): building the container images
(Docker Hub is not reachable here; CI builds them), `prisma migrate deploy`
with the real schema engine (CI runs it, also through the `ops` image, but
without TLS), the schema engine over TLS (`ops migrate` translates the URL
to Prisma's own `sslmode=require&sslaccept=strict&sslcert=` from its
documentation; the first real staging migration proves it), and everything
provider-specific.

## Open before a real staging (decisions for the owner)

- **Q-18** provider (the table above), **Q-15** host names, **Q-05** RPO/RTO,
  **Q-11** object storage, **Q-17** SMTP provider, **Q-20** routing by
  `/health` or `/ready`.
- **EXTERNAL VALIDATION REQUIRED**: the provider's DPA and sub-processors,
  data residency of backups and logs.
