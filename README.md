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

| Phase | Content                                         | State   |
| ----- | ----------------------------------------------- | ------- |
| 1     | Monorepo, tooling, database, migrations, config | done    |
| 2     | Auth, users, venues, memberships, RBAC (API)    | done    |
| 3     | Tables, QR codes, guest sessions                | done    |
| 4     | Categories, products, modifiers, image upload   | done    |
| 5     | Orders, state machine, pricing, idempotency     | done    |
| 6     | Waiter dashboard, realtime, worker              | next    |
| 7-13  | UIs, hardening, deploy                          | planned |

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
```

`pnpm db:seed` prints the demo users, their development password and the
development QR URLs. There is no web UI yet (phases 6-8); the API can be tried
from `/api/docs`. Uploaded images are kept in `.data/storage` in development.

Without Docker, or on a network where the Prisma engine cannot be downloaded,
see [docs/TESTING.md](docs/TESTING.md).

## Scripts

| Script                            | What it does                                                   |
| --------------------------------- | -------------------------------------------------------------- |
| `pnpm lint` / `pnpm format:check` | ESLint (no warnings allowed) / Prettier                        |
| `pnpm typecheck`                  | `tsc --noEmit` in every package                                |
| `pnpm test`                       | all tests (`test:unit`, `test:db`, `test:api` for one project) |
| `pnpm dev:api`                    | run the API with reload                                        |
| `pnpm db:validate`                | validate `schema.prisma`                                       |
| `pnpm db:generate`                | generate the Prisma client                                     |
| `pnpm db:migrate`                 | `prisma migrate deploy` (owner role)                           |
| `pnpm db:diff`                    | fail if `schema.prisma` and the migrations disagree            |
| `pnpm db:migrate:offline`         | apply migrations without the Prisma engine (development only)  |
| `pnpm db:seed`                    | seed the demo venue (development and test only)                |
| `pnpm roles:create`               | create the database roles on an existing PostgreSQL            |

## Layout

```
apps/api              NestJS REST API: auth, venues, members, tables, QR codes, guest sessions,
                      menu administration, images, the guest menu
packages/types        error codes, domain enums, realtime event shape
packages/shared       money, order state machine, RBAC, OIB, uuidv7, menu rules and limits
packages/validation   shared Zod schemas
packages/config       environment validation
packages/database     Prisma schema, migrations, seed, tenant context, test helpers
infrastructure/       database roles for local development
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

## Ground rules

- Money is integer minor units. `parseFloat` is banned by the linter.
- Every database access runs inside a tenant context; the runtime database role
  sees nothing without one.
- The frontend never talks to the database and never decides prices, statuses or tenancy.
- Nothing legal, fiscal or tax related is assumed. Such points are marked
  **EXTERNAL VALIDATION REQUIRED** in [docs/DECISIONS.md](docs/DECISIONS.md).
