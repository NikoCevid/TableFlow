# Environment

All configuration comes from environment variables, validated at process start
by `packages/config` (`loadEnv()`). Validation **fails fast** and reports every
problem at once, with variable names and reasons only: **a value is never
printed**.

Copy `.env.example` to `.env` for local development. `.env` is git-ignored.

## Variables

| Variable                 | Required | Default       | Description                                                                                    |
| ------------------------ | :------: | ------------- | ---------------------------------------------------------------------------------------------- |
| `APP_ENV`                |          | `development` | `development`, `test`, `staging` or `production`.                                              |
| `DATABASE_URL`           |   yes    |               | PostgreSQL URL of the **runtime role** (`tableflow_app`, subject to RLS).                      |
| `DATABASE_MIGRATION_URL` | tooling  |               | PostgreSQL URL of the **owner role**. Only migrations, seed and tests use it.                  |
| `SHADOW_DATABASE_URL`    |    CI    |               | Shadow database for `prisma migrate diff`. Read by `prisma.config.ts` only.                    |
| `REDIS_URL`              |   yes    |               | `redis://` or `rediss://` URL.                                                                 |
| `API_PORT`               |          | `3001`        | 1-65535.                                                                                       |
| `WEB_ORIGIN`             |   yes    |               | Exact origin of the web app (scheme + host, no path). Used for CORS and the CSRF origin check. |
| `LOG_LEVEL`              |          | `info`        | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`.                                  |
| `IP_HASH_SECRET`         |   yes    |               | HMAC key for hashing IP addresses. At least 32 characters. Raw IPs are never stored.           |
| `MFA_ENCRYPTION_KEY`     |   yes    |               | AES-256-GCM key for TOTP secrets: base64 of exactly 32 bytes (`openssl rand -base64 32`).      |
| `MFA_ENFORCEMENT`        |          | `true`        | `true` or `false`. May be `false` only in development and test.                                |
| `SESSION_IDLE_MINUTES`   |          | `720`         | Sliding idle timeout (5-1440). Must not exceed the absolute limit.                             |
| `SESSION_ABSOLUTE_HOURS` |          | `168`         | Absolute session lifetime (1-720).                                                             |
| `TRUST_PROXY_HOPS`       |          | `0`           | Number of trusted reverse proxies (0-10). Must match the real topology (see below).            |
| `EMAIL_PROVIDER`         |          | `console`     | `console` (development) or `memory` (tests only).                                              |
| `COOKIE_DOMAIN`          |          | unset         | Leave empty for host-only cookies (recommended).                                               |

Empty values (`COOKIE_DOMAIN=`) are treated as unset.

## Rules by environment

| Rule                                                                       | development / test | staging | production |
| -------------------------------------------------------------------------- | :----------------: | :-----: | :--------: |
| Secrets (`IP_HASH_SECRET`, `MFA_ENCRYPTION_KEY`) required                  |        yes         |   yes   |    yes     |
| The documented development secret values are accepted                      |        yes         | **no**  |   **no**   |
| Development database credentials (`tableflow:tableflow`, ...) are accepted |        yes         | **no**  |   **no**   |
| A database URL without a password is accepted                              |        yes         | **no**  |   **no**   |
| `WEB_ORIGIN` may be `http://`                                              |        yes         | **no**  |   **no**   |
| `MFA_ENFORCEMENT=false`                                                    |        yes         | **no**  |   **no**   |
| `EMAIL_PROVIDER=console`                                                   |        yes         |   yes   |   **no**   |
| `EMAIL_PROVIDER=memory`                                                    |     test only      | **no**  |   **no**   |
| Session cookies carry `Secure`                                             |         no         |   yes   |    yes     |

Always enforced:

- `DATABASE_URL` and `DATABASE_MIGRATION_URL` must differ. The running
  application must use the runtime role and should not be given the owner URL at all.
- `SESSION_IDLE_MINUTES` must not exceed `SESSION_ABSOLUTE_HOURS`.

**Production cannot start yet**: there is no production-grade email provider
adapter, and both existing providers are rejected there. This is intentional
(fail closed) and is resolved in the deployment phase (DECISIONS.md A-16).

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

`pnpm db:seed` prints the demo users and the development password. Owner,
manager and the platform administrator must enrol a TOTP authenticator on first
sign-in; set `MFA_ENFORCEMENT=false` in `.env` to skip that locally.
`EMAIL_PROVIDER=console` prints mail (including reset and invitation links) to
the terminal instead of sending it.

## Rotating `MFA_ENCRYPTION_KEY`

Not supported yet: the key encrypts every stored TOTP secret, and there is no
key id in the stored envelope. Changing the key makes every enrolled factor
undecryptable (verification then fails with an internal error and nothing is
revealed). Key rotation with versioned envelopes is planned with the
`SecretsProvider` in the deployment phase. Until then: generate the key once per
environment, back it up with the same care as the database.

## Secrets

- Never commit a real secret. CI scans the repository history with gitleaks.
- Development, staging and production use separate credentials.
- Generate secrets with a CSPRNG, for example `openssl rand -base64 32`.
