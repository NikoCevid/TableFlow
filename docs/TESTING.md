# Testing

Rule zero: **never claim a test passes without running it.** If something could
not be run, it is listed under "known limitations" in the phase report.

## Running

```bash
pnpm test            # everything
pnpm test:unit       # pure logic, no I/O
pnpm test:db         # integration tests against a real PostgreSQL
pnpm lint
pnpm typecheck
pnpm format:check
pnpm audit --audit-level high
```

`pnpm db:generate` must have run once (the generated Prisma client is not
committed).

## Projects (vitest.config.ts)

| Project    | Files                                                        | Needs                 |
| ---------- | ------------------------------------------------------------ | --------------------- |
| `unit`     | `packages/{types,shared,config,validation}/src/**/*.test.ts` | nothing               |
| `database` | `packages/database/**/*.test.ts`                             | PostgreSQL 16 + roles |

## Database tests

Always a **real PostgreSQL**, never mocks.

`createTestDatabase(name)` (from `@tableflow/database/testing`) drops and creates
`tableflow_test_<name>` and applies every migration. Each test file uses its own
database, so files run in parallel. There is no "truncate between tests":
several tables are append-only by design, so a reset is always drop + create.

The helper returns two pools:

- `db.owner`: the owner role. Not subject to RLS. For fixtures and verification.
- `db.app`: the runtime role, exactly as the application connects. Every
  security assertion is made through this pool.

Connection strings come from `TEST_DATABASE_OWNER_URL` / `TEST_DATABASE_APP_URL`,
then `DATABASE_MIGRATION_URL` / `DATABASE_URL`, then the local development defaults.

### Suites

| File                         | What it proves                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/integrity.test.ts`     | cross-tenant foreign keys are refused; partial unique indexes; every CHECK; order creation rules; totals at commit; **the database state machine against `@tableflow/shared` for every pair of statuses**; compare-and-swap; immutability; terminal orders; append-only tables; RESTRICT on delete; every foreign key has an index                                         |
| `test/rls.test.ts`           | as the **real runtime role**: role attributes; no context = 0 rows in every table; context A sees exactly A; no read/write/delete/move across tenants; malformed context values; least privilege (snapshot of the grant matrix, no DDL, no RLS bypass); `SECURITY DEFINER` lookups work without context and open nothing; platform functions need a platform administrator |
| `test/concurrency.test.ts`   | 30 parallel transactions get 30 consecutive sequence numbers; a rollback consumes none; 20 parallel orders from one table get numbers 1..20; 4 simultaneous confirms, exactly one wins; invitation acceptance, QR rotation and idempotency keys under contention                                                                                                           |
| `test/schema-drift.test.ts`  | the migrated database equals `schema.prisma`: tables, columns, types, nullability, defaults, enums, primary keys, indexes (including partial predicates), foreign keys. Offline replacement for `prisma migrate diff`                                                                                                                                                      |
| `test/prisma-client.test.ts` | the generated client through `withTenantContext()` as the runtime role: creating an order graph (nested rows inherit `venue_id`), tenant isolation, context never leaks across pooled connections, SQLSTATE mapping                                                                                                                                                        |
| `test/seed.test.ts`          | the seed refuses staging/production, is idempotent, and its QR tokens resolve                                                                                                                                                                                                                                                                                              |

### Snapshots that are specifications

Three inline snapshots are **reviewed specifications**, not conveniences. Never
update them with `-u` without a deliberate review:

- the RBAC matrix (`packages/shared/src/permissions.test.ts`);
- the order transition table (`packages/shared/src/order-state.test.ts`);
- the runtime role's privilege matrix (`packages/database/test/rls.test.ts`).

### Schema drift test

The migrations are hand-written whenever the Prisma schema engine is not
available. `test/support/prisma-schema.ts` is a strict parser of `schema.prisma`
(it throws on anything it does not understand) that derives the structure
Prisma Migrate would create, with Prisma's naming conventions; the test compares
it with the catalog of a freshly migrated database. It was checked by mutation:
dropping an index, changing nullability, a type, a default, a partial
predicate, a referential action, an enum value, adding a column and removing a
time zone each make it fail.

It is a strong check, not the authority. **CI runs the real
`prisma migrate diff --exit-code`** against a shadow database.

## Restricted networks (sandboxes)

If `binaries.prisma.sh` is unreachable, the Prisma CLI refuses to start. For
`validate`, `format` and `generate`, which need no engine:

```bash
export PRISMA_SCHEMA_ENGINE_BINARY=/bin/true PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING=1
pnpm db:validate && pnpm db:generate
```

`prisma migrate dev|deploy|diff` do need the engine and will not work. Use
`pnpm db:migrate:offline` to apply migrations to a local development database
and rely on the schema drift test. Do not set these variables in CI.

## Local database without Docker

```bash
# PostgreSQL 16 and Redis 7 installed natively
PGUSER=postgres bash infrastructure/postgres/init/01-roles.sh   # as a superuser
pnpm db:migrate        # or: pnpm db:migrate:offline
pnpm db:seed
```

## Later phases

- API integration tests (supertest, real database, in-memory email and rate
  limiter) and the auto-generated RBAC / tenant-isolation route tests: phase 2.
- Playwright end-to-end tests with axe accessibility checks: phase 11.
- k6 load test and chaos tests: phase 10.
