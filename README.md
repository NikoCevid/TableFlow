# TableFlow

Multi-tenant SaaS for cafés and bars: a guest scans the QR code on the table,
opens a mobile web menu without installing or registering anything, orders, and
follows the status live. Waiters see and advance orders in real time; owners
and managers run the venue from an admin console.

**Current scope: Lite.** No card payments, no cash records, no fiscalisation,
no receipts, no VAT calculation. The venue's existing cash register stays the
only fiscal system and the guest pays the waiter.

> An order in TableFlow is **not a receipt and not a fiscal document**. Amounts
> are an informative sum of menu prices at the time of ordering.

## Status

| Phase | Content                                         | State                                                                 |
| ----- | ----------------------------------------------- | --------------------------------------------------------------------- |
| 1     | Monorepo, tooling, database, migrations, config | done                                                                  |
| 2     | Auth, users, venues, memberships, RBAC (API)    | done                                                                  |
| 3     | Tables, QR codes, guest sessions                | done                                                                  |
| 4     | Categories, products, modifiers, image upload   | done                                                                  |
| 5     | Orders, state machine, pricing, idempotency     | done                                                                  |
| 6     | Waiter dashboard, realtime, worker              | done                                                                  |
| 7     | Guest UI                                        | done                                                                  |
| 8     | Admin UI                                        | done                                                                  |
| 9     | Audit browsing, basic analytics                 | done                                                                  |
| 10    | Security hardening, load and chaos tests        | done                                                                  |
| 11    | E2E and failure tests                           | done                                                                  |
| 12    | Deployment: images, ops tooling, TLS, runbooks  | done (provider-agnostic; real staging waits for the provider, Q-18)   |
| 13    | Production readiness                            | done (pilot waits for provider, venue and legal items, docs/PILOT.md) |

## Requirements

- Node.js 22, pnpm 9 (`corepack enable`)
- PostgreSQL 16 and Redis 7: Docker (`docker compose up -d`) or native installs
- No compiler is needed: the image library (`sharp`) and the password hasher
  install prebuilt binaries for Windows, macOS and Linux

## Quick start

```bash
pnpm install
cp .env.example .env

docker compose up -d      # PostgreSQL 16 + Redis 7, creates the two database roles
pnpm db:generate          # Prisma client
pnpm db:migrate           # apply migrations as the owner role
pnpm db:seed              # demo venue "Kafić Demo" (development only)

pnpm check                # lint + format check + typecheck + tests
pnpm dev:api              # API on http://localhost:3001/api/v1 (docs: /api/docs)
pnpm dev:worker           # outbox relay and scheduled jobs (realtime needs it)
pnpm dev:web              # web app on http://localhost:3000 (staff: /login)
```

`pnpm db:seed` prints the demo users, their development password and the
development QR URLs: open one on a phone (or a narrow browser window) to
order as a guest. The waiter (`waiter@kafic-demo.test`) signs in without a
second factor on `/login`; owner and manager set up TOTP on first sign-in.
Uploaded images are kept in `.data/storage` in development.

Without Docker, or on a network where the Prisma engine cannot be downloaded,
see [docs/TESTING.md](docs/TESTING.md).

## Scripts

| Script                            | What it does                                                          |
| --------------------------------- | --------------------------------------------------------------------- |
| `pnpm lint` / `pnpm format:check` | ESLint (no warnings allowed) / Prettier                               |
| `pnpm typecheck`                  | `tsc --noEmit` in every package                                       |
| `pnpm test`                       | all tests (`test:unit`, `test:db`, `test:api` for one project)        |
| `pnpm dev:api` / `dev:worker`     | run the API / the worker with reload                                  |
| `pnpm dev:web`                    | run the web app (Next.js dev server)                                  |
| `pnpm test:e2e`                   | Playwright end-to-end tests with axe (fresh `tableflow_e2e`)          |
| `pnpm load`                       | k6 load test with integrity checks (needs k6; fresh `tableflow_load`) |
| `pnpm db:validate`                | validate `schema.prisma`                                              |
| `pnpm db:generate`                | generate the Prisma client                                            |
| `pnpm db:migrate`                 | `prisma migrate deploy` (owner role)                                  |
| `pnpm db:diff`                    | fail if `schema.prisma` and the migrations disagree                   |
| `pnpm db:migrate:offline`         | apply migrations without the Prisma engine (development only)         |
| `pnpm db:seed`                    | seed the demo venue (development and test only)                       |
| `pnpm roles:create`               | create the database roles on an existing PostgreSQL                   |
| `pnpm build`                      | production builds of the API, the worker and the web app              |
| `pnpm package <svc> <dir>`        | package api, worker, ops or web exactly as the container images do    |
| `pnpm smoke --api .. --web ..`    | post-deployment smoke test of an environment                          |

## Layout

```
apps/api              NestJS REST API (auth, venues, members, tables, QR codes, guest sessions,
                      menu, images, orders, events) and the Socket.IO realtime gateway
apps/worker           outbox relay to Redis/Socket.IO, escalation, retention, reconciler
apps/web              Next.js: guest UI (QR, menu, basket, live status), staff sign-in with MFA,
                      waiter board, administration
packages/ui           design system (tokens and components, no business logic)
packages/api-client   typed API client generated from the OpenAPI document
packages/types        error codes, domain enums, realtime event shape
packages/shared       money, order state machine, RBAC, OIB, uuidv7, menu rules and limits
packages/validation   shared Zod schemas
packages/config       environment validation
packages/database     Prisma schema, migrations, seed, tenant context, test helpers
infrastructure/       database roles (local development and managed PostgreSQL)
scripts/              bundling, packaging, smoke test
Dockerfile            images: api, worker, web, ops (migrations, verify, restore drill)
docs/                 decisions, architecture, database, security, API, testing, environment
```

## Documentation

- [docs/DECISIONS.md](docs/DECISIONS.md): approved decisions, assumptions, open questions
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): layers, tenant isolation, outbox
- [docs/DATABASE.md](docs/DATABASE.md): integrity rules, Row Level Security, privileges, migrations
- [docs/SECURITY.md](docs/SECURITY.md): authentication, sessions, MFA, RBAC, rate limits, known gaps
- [docs/API.md](docs/API.md): endpoints, conventions, error codes
- [docs/TESTING.md](docs/TESTING.md): how to run and what each suite proves
- [docs/ENVIRONMENT.md](docs/ENVIRONMENT.md): every environment variable and its rules
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): images, provisioning, what a provider must offer;
  runbooks in [docs/runbooks/](docs/runbooks/) (deploy, restore, incident, PostgreSQL, Redis,
  secrets rotation, and the venue fallback sheet in Croatian)
- [docs/PRIVACY.md](docs/PRIVACY.md): what personal data is processed, retention, data subject requests
- [docs/PILOT.md](docs/PILOT.md): go/no-go, onboarding a venue, running and stopping the pilot

## Ground rules

- Money is integer minor units. `parseFloat` is banned by the linter.
- Every database access runs inside a tenant context; the runtime database role
  sees nothing without one.
- The frontend never talks to the database and never decides prices, statuses or tenancy.
- Nothing legal, fiscal or tax related is assumed. Such points are marked
  **EXTERNAL VALIDATION REQUIRED** in [docs/DECISIONS.md](docs/DECISIONS.md).
