# Architecture

TableFlow is a **modular monolith** with a **transactional outbox**. It is
multi-tenant: one venue is one tenant, and tenant isolation is enforced in the
database (Row Level Security), not only in application code.

This document describes the target shape and marks what exists today.

## Repository layout

```
apps/
  api/        NestJS: REST (auth, venues, members, tables,  EXISTS
              QR codes, guests, menu, images, orders, events)
              Socket.IO gateway (realtime)                   EXISTS
  web/        Next.js: staff sign-in, waiter board           EXISTS
              guest UI (phase 7), admin UI (phase 8)
  worker/     outbox relay, BullMQ jobs (retention,         EXISTS
              reconciler, analytics)
packages/
  types/      error codes, domain enums, realtime event shape      EXISTS
  shared/     money, order state machine, RBAC, OIB, uuidv7,       EXISTS
              menu rules and limits
  validation/ shared Zod primitives and domain schemas              EXISTS
  config/     environment validation                                EXISTS
  database/   Prisma schema, migrations, seed, tenant context,      EXISTS
              test helpers
  ui/         design system, no business logic                      EXISTS
  api-client/ typed client generated from the OpenAPI document      EXISTS
infrastructure/postgres/init/   cluster roles for local development EXISTS
docs/
.github/workflows/ci.yml                                            EXISTS
.github/workflows/e2e.yml                                           EXISTS
```

Workspace packages export TypeScript sources (`main: ./src/index.ts`) and run
through `tsx` / Vitest. The production bundle of the API is built in the
deployment phase.

## Request flow

```
Frontend -> API controller (thin) -> Application service -> Domain (state machine, money, pricing)
         -> tenant-scoped Prisma / repository -> PostgreSQL / external services
```

- Controllers contain no business logic. Business logic lives in services and
  in `packages/shared`.
- The frontend contains no business logic. It never trusts prices, never sets a
  status, and never sends `venue_id`, `table_id` or a role as an authority. It
  may import the permission catalogue only to hide controls.
- Ports and adapters are used **only** for external integrations
  (`EmailProvider`, `StorageProvider`, later `PaymentProvider`,
  `FiscalizationProvider`, `SecretsProvider`). No vendor code outside adapters.

## Package dependency rules

```
types  <-  shared  <-  validation
  ^          ^
  |          |
config     database  <-  apps/api, apps/worker
```

Enforced by ESLint (`eslint.config.mjs`):

- `apps/web`, `packages/ui` and `packages/validation` must not import
  `@prisma/*` or `@tableflow/database`. The web app reaches data through the API only.
- `parseFloat` is banned everywhere: money is parsed with `parseToMinorUnits()`.
- `no-explicit-any` is an error.

## Tenant isolation

Every transaction runs with a tenant context taken from the **authenticated
principal** (never from a request body):

```ts
await withTenantContext(prisma, { venueId, userId }, async (tx) => {
  // every query here is filtered by Row Level Security
});
```

- `withTenantContext` opens one transaction and calls
  `set_config('app.venue_id' | 'app.user_id', value, true)`. The setting is
  transaction-local, so it cannot leak through a connection pool and it works
  behind PgBouncer in transaction mode.
- The API connects as `tableflow_app`: not the table owner, `NOSUPERUSER`,
  `NOBYPASSRLS`. Without a context it sees **nothing** (fail closed).
- The API wraps this helper as `Db.run(context, fn)`
  (`apps/api/src/infra/db/db.service.ts`), the only way application code
  reaches the database. There is no "bare" Prisma call in domain code.
- The few queries that must run before a context exists (resolving a QR token,
  a guest session cookie, an invitation token) go through `SECURITY DEFINER`
  functions that return one row for one unguessable secret.

Details: [DATABASE.md](./DATABASE.md).

## API structure

```
apps/api/src/
  app.factory.ts     createApp(): the one place that assembles the application
  app.module.ts      module graph; global guards in a fixed order
  common/
    guards/          OriginGuard -> SessionGuard -> RateLimitGuard -> PolicyGuard
    security/        policy decorators, rate-limit decorator, route catalogue
    http/            request id, request meta (hashed IP), CORS, JSON body, raw body
                     (image upload), image responses, cookie, ETag, API paths, pipes
    errors/          AppError and the exception filter (the standard envelope)
  infra/             db (Db.run + definer wrappers), audit, e-mail port and adapters,
                     storage port and adapters, rate limiter port and adapters,
                     logging, background tasks
  modules/           auth, venues, members, tables (+ QR codes), media (images),
                     menu (categories, products, modifiers, the menu views), guest, health
  openapi/           @ApiDoc and the generated document
```

- **No `emitDecoratorMetadata`** (Vitest/esbuild cannot emit it): every
  constructor parameter has an explicit `@Inject(Token)`. Bodies are validated
  by `ZodPipe(schema)` with the schemas of `@tableflow/validation`.
- **Deny by default.** A route without a policy decorator is refused and a test
  fails. Details: [SECURITY.md](./SECURITY.md).
- Controllers translate HTTP to a service call and back; they hold no rules.
- Everything external is injected through `createApp(deps)` (database client,
  Redis, clock, e-mail provider, object storage, rate limiter, logger), which is how the tests
  run the real application with only its edges replaced.
- A change and its audit row are written in the **same transaction**.
- **Storage before database** when an object and a row belong together: the QR
  image is stored first and the code registered second. A failure in between
  leaves an image of a token that opens nothing; the opposite order could leave
  a working code whose image can never be rendered again.
- **Lock order**: the venue row first, then one row of a table, a media asset
  or a product. Staff changes re-check the actor's role under a shared lock on
  the venue row (membership changes take it exclusively); guest session
  creation locks only the table row. **Every change of the menu takes the venue
  row exclusively**, which serialises menu edits per venue.
- **Whole-menu reads run in one snapshot** (`Db.snapshot`, REPEATABLE READ):
  an answer assembled from several queries never mixes two states. Never used
  for writes.
- **An image has two stores that must agree** (a row and a file). The rule that
  keeps them in step: the processed file is written only while the row is
  locked and found PENDING, in the transaction that makes it READY; files are
  deleted only after the transaction that deleted the row has committed; keys
  are derived from the venue and the id, never stored and read back.
- **Rules shared by the menu and the order** live in `packages/shared`
  (`isProductOrderable`, `isSelectionValid`): what a guest sees as orderable is
  what the server will accept.

Endpoints: [API.md](./API.md).

## Principals

| Principal        | Source                                                             | Context it runs with                                                                |
| ---------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `StaffPrincipal` | session cookie + **active membership**                             | `venueId` + `userId`                                                                |
| `GuestPrincipal` | guest session cookie (from a QR scan), re-checked on every request | `venueId` only; venue, table and code come from the session, never from the request |
| `PLATFORM_ADMIN` | flag on the user                                                   | `userId` only; no implicit venue access                                             |

`GUEST` is not an RBAC role. The role of a staff principal is derived from the
membership row, never from the client.

## Money

One module (`packages/shared/src/money.ts`) is the only place where monetary
arithmetic happens. Amounts are integers in minor units. The gross price is the
source of truth. Orders snapshot names and prices at creation, so later menu
changes never alter an existing order.

## Order state machine

```
PENDING        -> CONFIRMED | CANCELLED
CONFIRMED      -> IN_PREPARATION | CANCELLED
IN_PREPARATION -> READY | CANCELLED      (CANCELLED: OWNER, reason mandatory)
READY          -> DELIVERED | CANCELLED  (CANCELLED: OWNER, reason mandatory)
DELIVERED, CANCELLED are terminal
```

Defined once in `packages/shared/src/order-state.ts` and mirrored by a database
trigger; a test compares the two for every pair of statuses. Transitions are a
compare-and-swap on `orders.version`:

```sql
UPDATE orders SET status = :to, version = version + 1
 WHERE id = :id AND version = :v AND status = :from
```

Zero rows means a conflict (or an idempotent no-op if the order is already in
the target state). Every transition writes `order_status_history` and an outbox
event in the same transaction.

Order creation (`GuestOrdersService.place`) is one transaction: venue row
`FOR SHARE` (waits for a menu change in progress), table row
`FOR NO KEY UPDATE` (serialises everything that happens at one table: caps,
idempotency, session re-check), idempotency claim, session and QR re-check,
open-order caps, catalogue load, `priceOrder()` from `packages/shared`,
business day (`businessDate()`), `next_order_number`, order + lines +
modifiers + history + audit, AUTO confirmation, the stored answer, and the
outbox events last. Pricing, the business day and the selection rules are pure
functions in `packages/shared`, tested with properties.

## Transactional outbox

Critical side effects (realtime events, jobs) are never fired "after commit".
The service inserts an `outbox_events` row in the same transaction as the state
change; the worker publishes it. Events carry a per-venue, gap-free `seq`, so a
client that reconnects can ask for everything after the last `seq` it saw.
Redis is never a source of truth.

## Realtime

```
API transaction ──> outbox_events (seq per venue) ──> worker relay ──> Redis (Socket.IO adapter)
                                                                      │
                     browser <── socket (/staff or /guest, rooms chosen by the server) <── API
                     browser ──> REST GET of the order (authorised again)
```

- The API writes an outbox event in the same transaction as every change.
  The worker (`apps/worker`, role `tableflow_worker`) claims pending events,
  publishes them through the Socket.IO Redis emitter and marks them
  published: at-least-once, per venue in seq order (A-108).
- Every API instance attaches the Redis adapter, so an event reaches the
  socket wherever it is connected. Payloads are `{type, id, version, seq}`;
  clients refetch over REST.
- Clients that were away ask `GET /venues/:id/events?after=seq`; `reset`
  means reload (A-110). The waiter board also polls every 15 s.
- Redis is never the source of truth: when it is down, events wait in the
  outbox and boards catch up over REST.

## Worker

`apps/worker` is a separate process with its own environment
(`WORKER_DATABASE_URL`, worker role): the relay loop, BullMQ job schedulers
(retention, reconciler, analytics; escalation removed in A-213) with retries and a dead-letter set, a
health endpoint (`/health`, `/ready` on `WORKER_HEALTH_PORT`) and graceful
shutdown. It can do nothing in the database except call the `worker_*`
functions (A-106); every time is the database's (A-107).

## Web app

`apps/web` (Next.js App Router, `next-intl`, Croatian first). Route groups
`(staff)` (sign-in, second factor), `(waiter)` (venues, board) and `(guest)`
(`/menu`, `/cart`, `/orders`), plus the QR landing `/t/<token>`, and
`(admin)` (`/venues/:id/admin/...`: overview, menu, tables and QR, staff,
settings, orders). Account pages (`/account`, `/forgot-password`,
`/reset-password`, `/invitation`) and the platform page (`/platform`) are in
`(staff)`. Admin helpers (`src/lib/admin`: form checks with the shared
schemas, changed-field diffs, prices, uploads, the order query) are pure and
unit-tested. The guest's session and basket live in `GuestProvider`
(`src/lib/guest`); the basket is priced by the shared `priceOrder`. Every page is rendered per request (the strict CSP's nonce, `src/proxy.ts`, A-151); pages run in the browser and talk to the API
with the typed client (`packages/api-client`) and the API's cookie; the web
server has no session and no business rules (A-114). The board's state lives
outside React (`BoardStore`) and is kept in step by `OrdersSync`
(`apps/web/src/lib`), both pure and unit-tested. The board by tables (A-187)
derives each table's state from the same orders (`board-tables.ts`) and reads the
published floor plans again when `OrdersSync` hears `floor_plan.changed`.

## Errors

Every API error has the same envelope and never a stack trace:

```json
{ "error": { "code": "...", "message": "...", "details": {}, "request_id": "..." } }
```

Codes are a closed catalogue in `packages/types/src/errors.ts`. Database
refusals carry SQLSTATE codes (`DB_ERROR_CODES` in `@tableflow/database`) which
services map to API codes.

## Lite scope guardrails

- An order is **not** a receipt and **not** a fiscal document. No UI may present
  it as one. Amounts are an informative sum of menu prices at ordering time.
- There are no payment, receipt or fiscal tables. They arrive later as additive
  migrations; nothing in the current schema needs to be rewritten for them.
