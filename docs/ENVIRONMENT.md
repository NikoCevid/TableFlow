# Environment

All configuration comes from environment variables, validated at process start
by `packages/config` (`loadEnv()`). Validation **fails fast** and reports every
problem at once, with variable names and reasons only: **a value is never
printed**.

Copy `.env.example` to `.env` for local development. `.env` is git-ignored.

## Variables

| Variable                             |      Required       | Default         | Description                                                                                                                                                                                                                                         |
| ------------------------------------ | :-----------------: | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                            |                     | `development`   | `development`, `test`, `staging` or `production`.                                                                                                                                                                                                   |
| `DATABASE_URL`                       |         yes         |                 | PostgreSQL URL of the **runtime role** (`tableflow_app`, subject to RLS). Staging/production: `sslmode=verify-full` only (below).                                                                                                                   |
| `DATABASE_MIGRATION_URL`             |       tooling       |                 | PostgreSQL URL of the **owner role**. Only migrations, seed and tests use it.                                                                                                                                                                       |
| `SHADOW_DATABASE_URL`                |         CI          |                 | Shadow database for `prisma migrate diff`. Read by `prisma.config.ts` only.                                                                                                                                                                         |
| `REDIS_URL`                          |         yes         |                 | `redis://` or `rediss://` URL. Staging/production: `rediss://` (TLS), or `redis://` under the rule of `REDIS_PRIVATE_NETWORK`.                                                                                                                      |
| `REDIS_PRIVATE_NETWORK`              |                     | `false`         | `true`: Redis is a container of the same server, on a network that never leaves it (A-217). Only then may `REDIS_URL` be `redis://` in staging and production, and only with a container name as its host and a password of at least 24 characters. |
| `API_PORT`                           |                     | `3001`          | 1-65535.                                                                                                                                                                                                                                            |
| `WEB_ORIGIN`                         |         yes         |                 | Exact origin of the web app (scheme + host, no path). Used for CORS and the CSRF origin check.                                                                                                                                                      |
| `LOG_LEVEL`                          |                     | `info`          | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`.                                                                                                                                                                                       |
| `IP_HASH_SECRET`                     |         yes         |                 | HMAC key for hashing IP addresses. At least 32 characters. Raw IPs are never stored.                                                                                                                                                                |
| `IDEMPOTENCY_HASH_SECRET`            | staging, production | public dev key  | HMAC-SHA256 key of `idempotency_keys.request_hash` (A-203). At least 32 bytes, not the same as `IP_HASH_SECRET`, never logged. Development and test fall back to a public key.                                                                      |
| `MFA_ENCRYPTION_KEY`                 |         yes         |                 | AES-256-GCM key for TOTP secrets: base64 of exactly 32 bytes (`openssl rand -base64 32`).                                                                                                                                                           |
| `MFA_ENFORCEMENT`                    |                     | `true`          | `true` or `false`: the second factor of platform administrators (A-192). May be `false` only in development and test.                                                                                                                               |
| `SESSION_IDLE_MINUTES`               |                     | `720`           | Sliding idle timeout (5-1440). Must not exceed the absolute limit.                                                                                                                                                                                  |
| `SESSION_ABSOLUTE_HOURS`             |                     | `168`           | Absolute session lifetime (1-720).                                                                                                                                                                                                                  |
| `TRUST_PROXY_HOPS`                   |                     | `0`             | Number of trusted reverse proxies (0-10). Must match the real topology (see below).                                                                                                                                                                 |
| `EMAIL_PROVIDER`                     |                     | `console`       | `smtp` (staging, production), `console` (development only) or `memory` (tests only).                                                                                                                                                                |
| `SMTP_HOST`                          |      with smtp      |                 | Host name of the provider's submission server.                                                                                                                                                                                                      |
| `SMTP_PORT`                          |                     | `587`           | 1-65535 (465 with `SMTP_TLS=implicit`).                                                                                                                                                                                                             |
| `SMTP_TLS`                           |                     | `starttls`      | `starttls` (STARTTLS required, never falls back to clear text) or `implicit` (TLS from the first byte). TLS 1.2+, verified. `none`: a local mail catcher, development and test only (A-217).                                                        |
| `SMTP_USER`, `SMTP_PASSWORD`         |      with smtp      |                 | Submission credentials (password never logged). Not needed with `SMTP_TLS=none`.                                                                                                                                                                    |
| `EMAIL_FROM`                         |      with smtp      |                 | Sender: `no-reply@example.hr` or `TableFlow <no-reply@example.hr>`. The domain needs SPF/DKIM/DMARC at the provider.                                                                                                                                |
| `MFA_PREVIOUS_ENCRYPTION_KEYS`       |                     | unset           | Comma-separated old MFA keys during a key rotation only (runbooks/secrets-rotation.md). Must not contain the current key.                                                                                                                           |
| `METRICS_PORT`                       |                     | `0`             | Port of the Prometheus endpoint `/metrics` (0 = off). Internal network only: never expose it publicly.                                                                                                                                              |
| `SENTRY_DSN`                         |                     | unset           | Error reports to Sentry (an EU region), `https://<key>@<host>/<project>`. Unset = no reports. One DSN for the API, the worker and the web server. A-174, A-217.                                                                                     |
| `OTEL_EXPORTER_OTLP_ENDPOINT`        |                     | unset           | Tracing (OTLP/HTTP) to any collector; `https://` outside development. Unset = no tracing. Read by the preloaded `telemetry.mjs`.                                                                                                                    |
| `OTEL_EXPORTER_OTLP_HEADERS`         |                     | unset           | Standard OpenTelemetry variable, e.g. the backend's API key (`key=value,...`).                                                                                                                                                                      |
| `OTEL_SERVICE_NAME`                  |                     | `tableflow-api` | Service name on the spans. Other standard `OTEL_*` variables (sampler, batch delays) apply as documented by OpenTelemetry.                                                                                                                          |
| `STORAGE_PROVIDER`                   |                     | `local`         | `local` (a directory; not allowed in production), `s3` (an S3-compatible bucket), or `memory` (tests only).                                                                                                                                         |
| `STORAGE_LOCAL_DIR`                  |                     | `.data/storage` | Directory of the `local` provider. Relative paths are resolved against the repository root; must be absolute in staging.                                                                                                                            |
| `S3_BUCKET`                          |      with `s3`      |                 | Bucket name. Private: no public access.                                                                                                                                                                                                             |
| `S3_REGION`                          |      with `s3`      |                 | Region (an EU region; decision D-10).                                                                                                                                                                                                               |
| `S3_ACCESS_KEY_ID`                   |      with `s3`      |                 | Access key of a user that may only get, put and delete objects in this bucket.                                                                                                                                                                      |
| `S3_SECRET_ACCESS_KEY`               |      with `s3`      |                 | Its secret. Never logged.                                                                                                                                                                                                                           |
| `S3_ENDPOINT`                        |                     | unset           | For S3-compatible services; leave unset for AWS. Must be `https://` in staging and production.                                                                                                                                                      |
| `S3_FORCE_PATH_STYLE`                |                     | `false`         | `true` for services that need `host/bucket/key` addressing.                                                                                                                                                                                         |
| `S3_DIRECT_UPLOADS`                  |                     | `true`          | `false`: browsers upload through the API instead of straight to the bucket, so the bucket needs no CORS and no lifecycle rule (A-217: production).                                                                                                  |
| `GUEST_SESSIONS_PER_CODE_MAX`        |                     | `60`            | Live guest sessions one QR code may hold (1-1000). Beyond it the stalest idle session makes room.                                                                                                                                                   |
| `GUEST_SESSIONS_PER_CODE_AND_IP_MAX` |                     | `12`            | The same for one client address at one code. Must not exceed the per-code value.                                                                                                                                                                    |
| `GUEST_OPEN_ORDERS_PER_SESSION_MAX`  |                     | `3`             | Orders one guest session may have not yet accepted / not yet seen (1-50).                                                                                                                                                                           |
| `GUEST_OPEN_ORDERS_PER_TABLE_MAX`    |                     | `10`            | The same for all guests of one table (1-500). Must not be below the per-session value.                                                                                                                                                              |
| `RATE_LIMIT_OVERRIDES`               |                     | unset           | JSON object replacing individual rate limits (see below).                                                                                                                                                                                           |
| `REALTIME_REVALIDATE_SECONDS`        |                     | `30`            | How often every open realtime connection is re-checked (5-300).                                                                                                                                                                                     |
| `COOKIE_DOMAIN`                      |                     | unset           | Leave empty for host-only cookies (recommended; lets both cookies use the `__Host-` prefix, A-161).                                                                                                                                                 |
| `NODE_EXTRA_CA_CERTS`                |                     | unset           | Node.js: a PEM file of extra CAs, for a provider whose database or Redis certificate is not signed by a public CA.                                                                                                                                  |

Empty values (`COOKIE_DOMAIN=`) are treated as unset.

### Worker (`apps/worker`)

| Variable                            | Required | Default | Description                                                                                                                  |
| ----------------------------------- | :------: | ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `WORKER_DATABASE_URL`               |   yes    |         | PostgreSQL URL of the **worker role** (`tableflow_worker`). Staging and production refuse empty or development credentials.  |
| `REDIS_URL`, `APP_ENV`, `LOG_LEVEL` |          |         | As for the API.                                                                                                              |
| `WORKER_HEALTH_PORT`                |          | `3002`  | `/health` and `/ready` (0 = off).                                                                                            |
| `WORKER_RELAY_INTERVAL_MS`          |          | `250`   | Pause of the relay when nothing is pending (50-10000).                                                                       |
| `WORKER_RELAY_BATCH`                |          | `200`   | Events per relay batch (1-1000).                                                                                             |
| `WORKER_RELAY_PER_VENUE`            |          | `50`    | Events per venue per batch (1-1000).                                                                                         |
| `WORKER_CLEANUP_INTERVAL_MINUTES`   |          | `60`    | Retention job interval (1-1440).                                                                                             |
| `WORKER_ANALYTICS_INTERVAL_SECONDS` |          | `60`    | How often changed business days are aggregated for analytics (10-3600).                                                      |
| `WORKER_OUTBOX_ALERT_SECONDS`       |          | `30`    | Alert when the oldest pending event is older (5-3600).                                                                       |
| `GUEST_SESSION_RETENTION_DAYS`      |          | `30`    | Retention of ended guest sessions (1-3650). **EXTERNAL VALIDATION REQUIRED.**                                                |
| `ORDER_NOTE_RETENTION_DAYS`         |          | `30`    | Days after an order is placed when its notes are removed by the hourly job (1-365, A-201). **EXTERNAL VALIDATION REQUIRED.** |
| `OUTBOX_RETENTION_HOURS`            |          | `72`    | How long published events stay available for catch-up (1-8760).                                                              |
| `SENTRY_DSN`                        |          | unset   | As for the API (dead-lettered jobs, relay outages, undeliverable events).                                                    |

### Web (`apps/web`): build arguments

| Variable                            | Required | Description                                                                                                                                                                                                                     |
| ----------------------------------- | :------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_API_ORIGIN`            |   yes    | Origin of the API as the browser reaches it (no path). `https` except on localhost. Inlined at **build** time; the build fails without it. Must be on the same site as the web app (A-114).                                     |
| `NEXT_PUBLIC_STORAGE_UPLOAD_ORIGIN` | with S3  | Origin of the pre-signed upload URLs (`STORAGE_PROVIDER=s3`): the browser uploads images there, so the web app's CSP must allow it (`connect-src`). Without it uploads to S3 are blocked by the browser. Inlined at build time. |

The API's `WEB_ORIGIN` must be the web app's origin (CORS, CSRF and the
realtime handshake all check it).

Both are compiled into the browser code, so **a web build (image) belongs to
one environment** (A-160): staging and production each build their own web
image from the same commit. At run time the standalone server reads
`PORT` and `HOSTNAME`, for its own error reports (A-217) `APP_ENV` and
`SENTRY_DSN` (it holds no other secret), and for the legal pages (A-218) the
variables below. `loadLegalEnv` in `packages/config` checks them when the server starts (A-219): in staging and
production it stops without the four `LEGAL_*`, naming the variables and never
a value. Elsewhere an unset one is shown as "nije upisano".

| Variable                       | Default | Description                                                                                                      |
| ------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `LEGAL_OPERATOR_NAME`          | unset   | The operator's company name on `/privatnost` and `/uvjeti`. **Required in staging and production.**              |
| `LEGAL_OPERATOR_OIB`           | unset   | The operator's OIB; the check digit must be right, in every environment. **Required in staging and production.** |
| `LEGAL_OPERATOR_ADDRESS`       | unset   | The operator's address. **Required in staging and production.**                                                  |
| `LEGAL_PRIVACY_EMAIL`          | unset   | Where requests about personal data go; must be an e-mail address. **Required in staging and production.**        |
| `ORDER_NOTE_RETENTION_DAYS`    | `30`    | **The worker's value.** The page states it. `compose.yml` of production gives both the one value of `.env`.      |
| `GUEST_SESSION_RETENTION_DAYS` | `30`    | As above.                                                                                                        |

### Operations (`ops` image, `packages/database/scripts/ops.ts`)

| Variable                                                                                                               |          Required          | Description                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------- | :------------------------: | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                                                                                                              |                            | As above; staging/production apply the TLS rule to the URL below.                                                                        |
| `DATABASE_MIGRATION_URL`                                                                                               |            yes             | The **owner role**. `ops` never uses a runtime role.                                                                                     |
| `DATABASE_ADMIN_URL`, `DATABASE_URL`, `WORKER_DATABASE_URL`                                                            |     `provision-roles`      | The provider's administrator (for this one run), and the two runtime URLs whose passwords the roles get.                                 |
| `WEB_ORIGIN`                                                                                                           |       for bootstrap        | The set-password link of `bootstrap-platform-admin` points there.                                                                        |
| `MFA_ENCRYPTION_KEY`, `MFA_PREVIOUS_ENCRYPTION_KEYS`                                                                   |      `reencrypt-mfa`       | The new key and the old ones (runbooks/secrets-rotation.md).                                                                             |
| `RESTORE_TARGET_URL`                                                                                                   |                            | `restore-drill`: owner URL on the server that receives the copy (default: the source server). Must allow the role to create a database.  |
| `BACKUP_S3_ENDPOINT`, `BACKUP_S3_REGION`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` |    `backup`, `restore`     | The backup bucket, at another company than the database. Never the bucket of the live images. `https://` only in staging and production. |
| `BACKUP_AGE_RECIPIENT`                                                                                                 |          `backup`          | The age PUBLIC key (`age1...`) the backups are encrypted to. A private key is refused.                                                   |
| `BACKUP_HEARTBEAT_URL`                                                                                                 |                            | Called after a good backup (a monitor's heartbeat address). A credential: never printed.                                                 |
| `S3_*`                                                                                                                 | `backup`, `restore-images` | The live image bucket, as for the API. Required in staging and production: a backup without the images is not complete.                  |

`ops` never takes a URL or a password as an argument (they would be visible in
the process list); `pg_dump`/`pg_restore` receive them as libpq variables of
their own process.

### End-to-end tests

`pnpm test:e2e` uses the root `.env` (or `.env.example`) for credentials and
replaces only the database name (`tableflow_e2e`, dropped and recreated each
run) and the Redis database (5, flushed). Ports 3100 (web), 3101 (API) and
3102 (worker) must be free. `PLAYWRIGHT_CHROMIUM_EXECUTABLE` points
Playwright at an installed Chromium; `E2E_NEXT_DEV=1` runs against
`next dev`.

## Rules by environment

| Rule                                                                       | development / test |                staging                 |               production               |
| -------------------------------------------------------------------------- | :----------------: | :------------------------------------: | :------------------------------------: |
| Secrets (`IP_HASH_SECRET`, `MFA_ENCRYPTION_KEY`) required                  |        yes         |                  yes                   |                  yes                   |
| The documented development secret values are accepted                      |        yes         |                 **no**                 |                 **no**                 |
| Development database credentials (`tableflow:tableflow`, ...) are accepted |        yes         |                 **no**                 |                 **no**                 |
| A database URL without a password is accepted                              |        yes         |                 **no**                 |                 **no**                 |
| `WEB_ORIGIN` may be `http://`                                              |        yes         |                 **no**                 |                 **no**                 |
| `MFA_ENFORCEMENT=false`                                                    |        yes         |                 **no**                 |                 **no**                 |
| `EMAIL_PROVIDER=console`                                                   |        yes         |                 **no**                 |                 **no**                 |
| `EMAIL_PROVIDER=smtp` without `SMTP_HOST`/`USER`/`PASSWORD`/`EMAIL_FROM`   |       **no**       |                 **no**                 |                 **no**                 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` over `http://` (tracing is then off)         |        yes         |                 **no**                 |                 **no**                 |
| `EMAIL_PROVIDER=memory`                                                    |     test only      |                 **no**                 |                 **no**                 |
| `STORAGE_PROVIDER=local`                                                   |        yes         |        yes (absolute directory)        |                 **no**                 |
| `STORAGE_PROVIDER=memory`                                                  |     test only      |                 **no**                 |                 **no**                 |
| `STORAGE_PROVIDER=s3` with an `http://` `S3_ENDPOINT`                      |        yes         |                 **no**                 |                 **no**                 |
| Session cookies carry `Secure`                                             |         no         |                  yes                   |                  yes                   |
| Cookie names `__Host-tf_session` / `__Host-tf_guest` (no `COOKIE_DOMAIN`)  |         no         |                  yes                   |                  yes                   |
| PostgreSQL without `sslmode=verify-full`                                   |        yes         |                 **no**                 |                 **no**                 |
| Redis without TLS (`redis://`)                                             |        yes         | only as `REDIS_PRIVATE_NETWORK` allows | only as `REDIS_PRIVATE_NETWORK` allows |
| `SMTP_TLS=none`                                                            |        yes         |                 **no**                 |                 **no**                 |
| `DATABASE_MIGRATION_URL` through a transaction pooler (port 6543)          |       **no**       |                 **no**                 |                 **no**                 |

Always enforced:

- `DATABASE_URL` and `DATABASE_MIGRATION_URL` must differ. The running
  application must use the runtime role and should not be given the owner URL at all.
- `SESSION_IDLE_MINUTES` must not exceed `SESSION_ABSOLUTE_HOURS`.

Staging and production need `EMAIL_PROVIDER=smtp` (A-170) and
`STORAGE_PROVIDER=s3` (staging may still use `local`); `console` would write
live reset and invitation links to the log, so it is refused (Q-06).

## TLS to PostgreSQL and Redis

Staging and production refuse a database URL (`DATABASE_URL`,
`DATABASE_MIGRATION_URL`, `WORKER_DATABASE_URL`) without a **verifying**
`sslmode` and a Redis URL without TLS (A-163): credentials and order data must
not cross even a "private" network in clear, and an unverified certificate
lets anyone on the path impersonate the server.

- Only `sslmode=verify-full` is accepted: it checks the certificate chain AND
  the host name in node-postgres and in libpq alike. `require`, `verify-ca`,
  `prefer`, `allow`, `disable`, `no-verify` and `uselibpqcompat` are refused.
- A provider CA that is not publicly trusted: `sslrootcert=/path/ca.pem` in
  the URL (PostgreSQL only) or `NODE_EXTRA_CA_CERTS=/path/ca.pem` (every
  connection of the process, Redis included). Mount the file read-only.
- Example: `postgresql://tableflow_app:<secret>@db.internal:5432/tableflow?sslmode=verify-full&sslrootcert=/etc/tableflow/db-ca.pem`

## Two database roles, two URLs

|                    | `DATABASE_URL`            | `DATABASE_MIGRATION_URL`  |
| ------------------ | ------------------------- | ------------------------- |
| Role               | `tableflow_app` (runtime) | `tableflow` (owner)       |
| Row Level Security | enforced                  | not applied (table owner) |
| Used by            | API, worker               | migrations, seed, tests   |
| Loaded by          | `loadEnv()`               | `loadToolingEnv()`        |

Tooling has its own loader (`loadToolingEnv()`) on purpose: tooling needs the
owner connection, the running application must not have it.

## `TRUST_PROXY_HOPS`

Rate limiting and IP hashing use the client IP. Behind a load balancer the API
reads it from `X-Forwarded-For`, which a client can forge. `TRUST_PROXY_HOPS`
tells the API how many proxies in front of it are trusted. Too high: clients can
spoof their IP and bypass rate limits. Too low: every request appears to come
from the proxy and one client can lock everyone out. Set it to the exact number
of proxies you operate.

## Running the API locally

```bash
cp .env.example .env
pnpm db:migrate && pnpm db:seed     # or db:migrate:offline
pnpm dev:api                        # http://localhost:3001/api/v1, docs at /api/docs
```

`pnpm db:seed` prints the demo users and the development password. The
platform administrator must enrol a TOTP authenticator on first sign-in (owners
and waiters need none, A-192); set `MFA_ENFORCEMENT=false` in `.env` to skip
that locally.
`EMAIL_PROVIDER=console` prints mail (including reset and invitation links) to
the terminal instead of sending it.

## `RATE_LIMIT_OVERRIDES`

Every rate limit has a default in code. A deployment can replace individual
rules with one JSON object:

```bash
RATE_LIMIT_OVERRIDES={"guestSessionCreatePerIp":{"limit":120,"windowSeconds":300},"loginPerIp":{"limit":20,"windowSeconds":900}}
```

- `limit` 1-1 000 000 attempts per `windowSeconds` 1-86 400.
- Rule names and defaults are listed in [SECURITY.md](./SECURITY.md).
- A name that is not a rule **stops the API at start-up**: a typo must not
  silently leave a default in place.
- Per-address limits for guests count everyone behind one NAT as one client.
  A large venue whose guests all use its Wi-Fi may need higher
  `guestSessionCreatePerIp` / `guestReadPerIp` values.

## Object storage

QR images and menu images are kept through the `StorageProvider` port. Nothing
in storage is reachable by a public URL: the API reads an object and streams it
to a caller it has authorised.

- `local`: files under `STORAGE_LOCAL_DIR`, private to the process user. For
  development. Images are uploaded through the API. Back the directory up
  together with the database: a lost QR image cannot be rendered again (the
  token is not stored), the code has to be rotated and the table re-printed.
- `s3`: an S3 or S3-compatible bucket. The only choice for production.
  Browsers upload images **straight to the bucket** with a short-lived
  pre-signed URL; the API reads the upload back, re-encodes it and stores the
  result.

What the bucket needs (set up by infrastructure, not by the application):

| Requirement                                                                    | Why                                                                                          |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| No public access                                                               | Every read goes through the API's authorisation.                                             |
| CORS: `PUT` from `WEB_ORIGIN`, request header `Content-Type`                   | The admin UI uploads from the browser.                                                       |
| Lifecycle rule: expire objects under `uploads/` after 1 day                    | Uploads that were never completed, or sent again after completion, are not tracked by a row. |
| Credentials limited to `GetObject`, `PutObject`, `DeleteObject` on this bucket | Least privilege.                                                                             |
| EU region, encryption at rest                                                  | Decision D-10.                                                                               |

Keys in the bucket: `uploads/venues/<venue>/<id>` (uninspected uploads, never
served), `venues/<venue>/media/<id>.webp` (menu images),
`venues/<venue>/qr/<id>.png` (QR images, which contain the table token).

With `S3_DIRECT_UPLOADS=false` (production, A-217) the CORS and the lifecycle
row do not apply: the upload comes through the API, which reads, re-encodes and
stores it, and nothing is ever written under `uploads/` by a browser.

The adapter has run against a real MinIO (signatures, private bucket,
pre-signed uploads), not yet against Supabase Storage: the first real upload
is on the checklist of DEPLOYMENT.md, section 11.

## Mail and storage on your own computer

```bash
docker compose up -d mailpit minio
```

Mailpit delivers nothing and shows every mail on <http://localhost:8025>:

```bash
EMAIL_PROVIDER=smtp
SMTP_HOST=localhost
SMTP_PORT=1025
SMTP_TLS=none
EMAIL_FROM=TableFlow <no-reply@tableflow.example>
```

MinIO is an S3 storage with the private bucket `tableflow` (console on
<http://localhost:9001>, `tableflow-dev` / `tableflow-dev-secret`):

```bash
STORAGE_PROVIDER=s3
S3_ENDPOINT=http://localhost:9000
S3_REGION=eu-central-1
S3_BUCKET=tableflow
S3_FORCE_PATH_STYLE=true
S3_ACCESS_KEY_ID=tableflow-dev
S3_SECRET_ACCESS_KEY=tableflow-dev-secret
S3_DIRECT_UPLOADS=false
```

## Rotating `MFA_ENCRYPTION_KEY`

Supported since phase 13 (A-171): stored secrets carry the id of their key,
`MFA_PREVIOUS_ENCRYPTION_KEYS` keeps old keys readable, and
`ops reencrypt-mfa` rewrites everything under the current key. The
procedure is in runbooks/secrets-rotation.md. Back every key up with the
database: a database restored without the key its secrets were written
with leaves those second factors unusable.

## Secrets

- Never commit a real secret. CI scans the repository history with gitleaks.
- Development, staging and production use separate credentials.
- Generate secrets with a CSPRNG, for example `openssl rand -base64 32`.
