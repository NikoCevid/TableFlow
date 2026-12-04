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
| 14a   | Floor plans: model, API, tests (A-183)          | done                                                                  |
| 14a2  | Sold out with one tap (A-184)                   | done                                                                  |
| 14b   | Floor plan editor for the platform (A-186)      | done                                                                  |
| 14c   | Waiter board by tables (A-187)                  | done                                                                  |
| 15    | Platform console (A-188, A-189, A-190)          | E1-E4 done (access, console, staff links, wizard and menu copy)       |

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
order as a guest. Owner, manager and waiter sign in on `/login` with e-mail
and password (a second factor is optional, in "Moj račun"); the platform
administrator sets up TOTP on first sign-in (A-192).
Uploaded images are kept in `.data/storage` in development.

Without Docker, or on a network where the Prisma engine cannot be downloaded,
see [docs/TESTING.md](docs/TESTING.md).

## Demo bez terminala

The whole app in Docker on http://localhost:3000, for **local manual testing
only** (A-178). Needs only Docker Desktop; no Node.js, pnpm or `.env`.

> **MFA is not enforced in the demo** (`MFA_ENFORCEMENT=false`, set only in
> `docker-compose.demo.yml`), so the platform admin signs in with the password
> alone too (owner and manager need no second factor anyway, A-192). Never use
> this setup for anything but local testing.

- **Windows:** double-click `scripts/demo/start.bat` (stop: `scripts/demo/stop.bat`).
- **macOS:** double-click `scripts/demo/start.command` (stop: `stop.command`).
  If macOS blocks it the first time: right-click, Open.

The start script checks that Docker is running, builds and starts the stack
(the first start takes several minutes), waits for
http://localhost:3000/login, opens it and prints the demo users, the password
(`tableflow-dev-password`) and guest QR links. After that the stack starts by
itself whenever Docker Desktop runs, until it is stopped.

| Script               | What it does                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm demo:up`       | build and start the demo stack (migrations; the seed only into an empty database)                                               |
| `pnpm demo:down`     | stop it and remove the containers; data is kept                                                                                 |
| `pnpm demo:reset`    | delete the demo database, Redis and images volumes, then start fresh                                                            |
| `pnpm demo:unlock`   | unlock accounts locked by wrong passwords or codes; nothing else changes                                                        |
| `pnpm demo:logs`     | follow the logs of every demo service                                                                                           |
| `pnpm demo:up:lan`   | the demo on this computer's LAN address over HTTPS, for a real tablet and phone (A-211; docs/PILOT.md, "Test u lokalnoj mreži") |
| `pnpm demo:down:lan` | stop the LAN demo; data and its CA are kept                                                                                     |

Open the demo at **http://localhost:3000**, not `127.0.0.1` or the machine's
network address: the API accepts requests only from `WEB_ORIGIN`
(`http://localhost:3000`), so from any other address signing in fails with
"Nema veze s poslužiteljem".

Ten wrong passwords in a row lock an account for 15 minutes; after that even
the right password is answered "Pogrešan e-mail ili lozinka". Wait, or run
`pnpm demo:unlock`.

The demo is a separate Compose project (`tableflow-demo`) with its own volumes,
so it does not touch the database of `pnpm dev:*`. It uses ports 3000 and 3001:
stop it before running `pnpm dev:api` / `dev:web`, and vice versa.

### Where the data is

Everything the demo stores stays in Docker volumes until `pnpm demo:reset`
(`demo:up`, `demo:down`, a restart of Docker or of the computer keep it):

| Volume                         | Content                            |
| ------------------------------ | ---------------------------------- |
| `tableflow-demo_postgres-data` | the database (orders, menu, staff) |
| `tableflow-demo_demo-storage`  | uploaded images                    |
| `tableflow-demo_redis-data`    | queues and counters (rebuildable)  |

`pnpm dev:*` uses `tableflow_postgres-data` (from `docker compose up -d`).

To look at the demo data (local development only; the demo database listens on
`127.0.0.1:5434`, owner role, development password):

- **Prisma Studio** (in the browser, from the repository root):

  ```bash
  # PowerShell
  $env:DATABASE_MIGRATION_URL="postgresql://tableflow:tableflow@localhost:5434/tableflow"
  pnpm --filter @tableflow/database exec prisma studio
  # bash
  DATABASE_MIGRATION_URL=postgresql://tableflow:tableflow@localhost:5434/tableflow \
    pnpm --filter @tableflow/database exec prisma studio
  ```

  It opens http://localhost:5555. For the `pnpm dev:*` database use the
  `DATABASE_MIGRATION_URL` of your `.env` instead.

- **DBeaver**: New connection, PostgreSQL, host `localhost`, port `5434`,
  database `tableflow`, user `tableflow`, password `tableflow`. Tables are in
  the schema `public`.

- **psql**: `docker compose -p tableflow-demo exec postgres psql -U postgres -d tableflow`.

The owner role sees every venue's rows and can change them: edit with care.

## Adding a new venue (platform console)

Everything happens in the platform console; nobody types a password for anyone
else, and the platform never sees the venue's orders (A-188 to A-190).

1. Sign in as a **platform administrator** (with your second factor) and open
   **Platforma → Dodaj kafić**.
2. **Podaci lokala**: name, city, address, legal name and OIB (only the name is
   required; the rest can wait for the settings).
3. **Prvi vlasnik**: the owner's e-mail, then "Dodaj kafić i prikaži link". The
   venue now exists. A link and its QR code show **once** and last 24 hours:
   the owner scans it on their phone (or you send the link), sets a password and
   the second factor. With mail set up, tick "Pošalji i e-mailom" to mail it too.
4. **Meni**: empty, or "Kopiraj iz drugog kafića" with or without prices and
   images. A copy is independent of its source; without prices everything is
   hidden at 0 until priced; nothing starts sold out.
5. **Gotovo** → "Otvori radni prostor". Stopped half way? The venue is on the
   list; its overview says what is left.
6. In the workspace: **Meni i cijene** (prices are edited right in the list),
   **Stolovi i QR**, **Tlocrt** (lay the room out, add its tables, "Zaključaj i
   objavi": tables made on the plan go live only now), **Osoblje i prijave** (add
   each waiter: their link and QR code show once; "Nova prijava" gives someone a
   new one and signs them out everywhere), **Postavke**.
7. Print and place the QR codes, scan each one once, and do a round with real
   phones (docs/PILOT.md).

`apps/web/e2e/onboarding-journey.spec.ts` runs exactly this, through to the first
accepted order.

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
