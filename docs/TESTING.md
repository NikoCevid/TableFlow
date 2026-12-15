# Testing

Rule zero: **never claim a test passes without running it.** If something could
not be run, it is listed under "known limitations" in the phase report.

## Running

```bash
pnpm test            # everything
pnpm test:unit       # pure logic, no I/O
pnpm test:db         # integration tests against a real PostgreSQL
pnpm test:api        # the real API over HTTP against a real PostgreSQL
pnpm test:web        # the web app's client-side logic
pnpm test:worker     # the worker against PostgreSQL and Redis
pnpm test:e2e        # Playwright + axe: real web build, API and worker (see below)
pnpm lint
pnpm typecheck
pnpm format:check
pnpm audit --audit-level high
pnpm deps:floors     # no installed copy below its security floor (A-196)
```

`pnpm db:generate` must have run once (the generated Prisma client is not
committed).

## When to push (A-206)

Commit locally as often as needed. **Push to `main` once per sub-phase** (or
when the product owner asks for a push), and only after a green local run of:

```bash
corepack pnpm check                      # floors, exceptions, lint, format, types, all tests
corepack pnpm --filter @tableflow/web e2e # production build
E2E_NEXT_DEV=1 corepack pnpm --filter @tableflow/web e2e # next dev, React StrictMode
```

**Both e2e modes run before every push (A-224 B).** CI runs the suite in
the production build and again in `next dev` with StrictMode, which reads
twice and compiles pages on demand: timing faults that the production run
never meets show up only there (A-224: a sign-out during a landing redirect
ended on `/login?next=…`). Pushing after the production run alone failed
CI's second step.

**The final run is on the commit that is pushed (A-212).** The last
`pnpm check` and e2e (and, when the push changes them, the images and Trivy)
run on exactly the commit that goes to `origin`: commit first, then run.
Any change after them, a test, a comment or a document included, means
running them again on the new commit before the push. (A-212 D+B: a spec
edited after the last lint failed CI and needed a second push.)

Every push costs about 50 to 55 GitHub Actions minutes (A-206); CI is the
second check, not the first. What a push runs:

| Workflow              | Runs on                             | Skipped when the push changes only                                                                                                                                     |
| --------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI: verify            | push to main, pull request          | `docs/**`, `**/*.md`                                                                                                                                                   |
| E2E (all three modes) | push to main, pull request          | `docs/**`, `**/*.md`, `.github/dependabot.yml` (A-210)                                                                                                                 |
| Secret scan           | every push and pull request         | never                                                                                                                                                                  |
| Images                | push to main, pull request; Mondays | `docs/**`, `**/*.md`, `apps/{api,worker}/test/**`, `packages/*/test/**`, `.github/dependabot.yml` (all in `.dockerignore`, checked by `scripts/images-filter.test.ts`) |

**Never, without the product owner's explicit approval:**

- `git push --force` or `git push --force-with-lease`, to any branch;
- deleting a branch on `origin`;
- rewriting the history of `main` (rebase, amend or reset of commits that
  are pushed).

A mistake on `main` is undone with a new commit (`git revert`), never by
rewriting what was pushed.

## Projects (vitest.config.ts)

| Project    | Files                                                                   | Needs                                                                       |
| ---------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `unit`     | `packages/{types,shared,config,validation,api-client}/src/**/*.test.ts` | nothing                                                                     |
| `web`      | `apps/web/src/**/*.test.ts`                                             | nothing                                                                     |
| `database` | `packages/database/**/*.test.ts`                                        | PostgreSQL 16 + roles                                                       |
| `api`      | `apps/api/**/*.test.ts`                                                 | PostgreSQL 16 + roles; Redis 7 for the realtime suites (skipped without it) |
| `worker`   | `apps/worker/**/*.test.ts`                                              | PostgreSQL 16 + roles; Redis 7 (skipped without it)                         |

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

| File                          | What it proves                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/integrity.test.ts`      | cross-tenant foreign keys are refused; partial unique indexes; every CHECK; order creation rules; totals at commit; **the database state machine against `@tableflow/shared` for every pair of statuses**; compare-and-swap; immutability; terminal orders; append-only tables; RESTRICT on delete; every foreign key has an index                                         |
| `test/rls.test.ts`            | as the **real runtime role**: role attributes; no context = 0 rows in every table; context A sees exactly A; no read/write/delete/move across tenants; malformed context values; least privilege (snapshot of the grant matrix, no DDL, no RLS bypass); `SECURITY DEFINER` lookups work without context and open nothing; platform functions need a platform administrator |
| `test/concurrency.test.ts`    | 30 parallel transactions get 30 consecutive sequence numbers; a rollback consumes none; 20 parallel orders from one table get numbers 1..20; 4 simultaneous confirms, exactly one wins; invitation acceptance, QR rotation and idempotency keys under contention                                                                                                           |
| `test/schema-drift.test.ts`   | the migrated database equals `schema.prisma`: tables, columns, types, nullability, defaults, enums, primary keys, indexes (including partial predicates), foreign keys. Offline replacement for `prisma migrate diff`                                                                                                                                                      |
| `test/prisma-client.test.ts`  | the generated client through `withTenantContext()` as the runtime role: creating an order graph (nested rows inherit `venue_id`), tenant isolation, context never leaks across pooled connections, SQLSTATE mapping                                                                                                                                                        |
| `test/seed.test.ts`           | the seed refuses staging/production, is idempotent, its QR tokens resolve, every seeded user can sign in with the documented development password, re-seeding resets a changed password and a lockout                                                                                                                                                                      |
| `test/auth.test.ts`           | authentication tables: nothing secret can be stored in the clear (format CHECKs); session, token and MFA-factor triggers; RLS by user as the runtime role; the `auth_*` definer functions; atomic single-use reset tokens; retention cleanup                                                                                                                               |
| `test/guest-access.test.ts`   | the guest session lookup follows its QR code live; a QR code is immutable and only moves forward; a guest session cannot be moved, extended or revived; a session's code must be a code of its own table                                                                                                                                                                   |
| `test/menu-integrity.test.ts` | an image starts PENDING and only moves forward; READY is immutable and WebP; **its storage key can only be its own** (also for the runtime role inside its venue); a product shows only a READY, undeleted image of its venue, also when it is restored; an attachment and a deletion of one image wait for each other and exactly one wins; a modifier stays in its group |
| `test/test-database.test.ts`  | the test infrastructure itself: teardown works while a runtime-role session is still closing (a forced drop would be refused: the owner role may not terminate runtime-role sessions), leftovers of a crashed run are replaced, unsafe database names are refused                                                                                                          |

### Snapshots that are specifications

These inline snapshots are **reviewed specifications**, not conveniences.
Never update them with `-u` without a deliberate review:

- the RBAC matrix (`packages/shared/src/permissions.test.ts`);
- one order through a café, A-182's flow
  (`apps/api/test/order-flow-regression.test.ts`; the same snapshot passes
  on 3ffcd9b, the last commit before A-205: A-208);
- the order transition table (`packages/shared/src/order-state.test.ts`);
- the runtime role's privilege matrix (`packages/database/test/rls.test.ts`);
- the route table with each route's policy and rate limits
  (`apps/api/test/rbac.test.ts`).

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

## Clock drift on Windows (WSL2)

On Windows, PostgreSQL and Redis in WSL2 containers run on a clock that can
differ from the Windows process of the tests by seconds (measured 2026-11-11:
both about 1.3 s behind). Tests therefore never compare a container's time
with `Date.now()` of the test or the API (fixed in `54709af`):

- `tf_uuidv7()` (`packages/database/test/worker.test.ts`): the UUID's time
  against `clock_timestamp()` read by the database in the same row;
- "the window really ends" (`apps/api/test/unit/rate-limiters.test.ts`):
  waits until Redis's own `TIME` passes the key's `PEXPIRETIME`;
- the replaced QR code with a grace period (`apps/web/e2e/failure.spec.ts`):
  the rotation is dated 10 minutes back (`rotateCode(..., rotatedMinutesAgo)`),
  so the grace period ends clearly in the past by the API's clock too.

A new test that needs "now" asks the service that keeps the time.

## Known intermittent tests

- `packages/database/test/test-database.test.ts` "drops the database even
  while a runtime-role session is still on its way out" (noted 2026-11-11):
  under the full `pnpm check` it once ran into the 30 s test timeout
  (`DROP DATABASE` waiting while the other suites create and drop theirs).
  It passes alone and in the next full runs. Not changed; if it fails, run
  the suite again, and look into it if it fails twice in a row.
- The `api` project under the full `pnpm check`, once (noted 2026-11-30, A-205
  phase 1, five new test files that day).
  - What failed: `afterAll` (`t.close()`) ran into the 60 s hook timeout in
    `auth-rate-limit`, `order-notes` and `reports`, and `guest-orders` "ten
    tables ordering at the same moment" had one answer that was not 201.
  - What followed: the four files passed alone (84 tests), and the next full
    run passed (129 files, 2922 tests) in a similar time.
  - The hook timeouts are not changed: most likely load, with closing apps
    dropping their databases at the same time as other suites. If they fail
    again, look into the time `t.close()` spends dropping the database.
  - **The non-201 answer was looked into** (2026-12-01, the product owner
    asked for it as a possible correctness problem, not a flake):
    - The answer itself was not recorded: the assertion printed only
      `false`.
    - A probe ran the same scene 200 times alone and 200 times inside the
      whole `api` project (57 files in parallel), 4,000 orders in all. It
      checked every answer and, each round, the database: every 201 is
      exactly one order, numbers 1..n each once, one outbox event per order,
      and a repeat with the same key makes nothing twice. **0 of 400 rounds
      failed**; the slowest round took 3.4 s.
    - For this valid basket the only non-201 answer the API can give under a
      stalled database is 409 `busy_try_again` with Retry-After: a lock
      waited for 5 s (55P03) or the whole transaction for 15 s (P2028). It
      creates nothing, and the guest's app sends it again with the same key
      (A-185). In that run other suites waited 60 s on the database.
    - The test asserted that the database answers within those limits, not
      only that numbering is right. **Changed:** it now sends as the app does
      (busy answers again, with the same key) and prints every answer if it
      fails.
    - A new deterministic test holds five of the ten tables too long: five
      orders are made (1..5), five are busy with nothing written. Sent again
      with the same keys they are 6..10; the five made before are replayed.
      Numbers are 1..10 each once, with one outbox event each.
    - No duplicate, wrong number or lost order was found.
- `packages/api-client/src/fresh.test.ts` "src/schema.ts is generated from
  the current openapi.json" (noted 2026-11-25): it ran into vitest's default
  5 s timeout once under the full `pnpm check` (it runs the generator, about
  2.4 s alone). Not a stale schema: it passed alone and in the next full run.
  **It failed again the same way on 2026-12-01** (fresh alone, 2.5 s): its
  timeout is now 30 s.
- RESOLVED 2026-12-05 (A-212): **checks that read files**.
  - What failed: `apps/web/src/no-hardcoded-colours.test.ts` ("the web app has
    no colour of its own") failed twice under the full `pnpm check` with "Test
    timed out in 5000ms" and passed alone.
  - The cause was the time limit, not the check.
    - The test reads the web app's 156 source files (1.1 MB) synchronously and
      searches them for a colour.
    - That takes 35 ms alone and **7.7 s** under the full `pnpm check`. At that
      moment dozens of API and database suites, PostgreSQL and Redis share the
      disk and the processor, and on Windows the antivirus also scans every
      file opened.
    - Vitest measures a synchronous test after it ends and fails it if it took
      longer than the limit, even though the answer is already known and
      correct. The `web` project has vitest's default limit of 5 s.
  - The answer depends only on the files, never on speed, and a synchronous
    scan of a finite tree cannot hang.
  - **Fix**: both file scans of the `web` project have no time limit
    (`{ timeout: 0 }`):
    - the colour check;
    - `apps/web/src/lib/admin/audit-labels.test.ts` (every audit action has
      Croatian words), which reads `apps/api/src` the same way.
  - Every other test keeps its limit, so a real hang is still caught. The
    check itself is unchanged and still fails on a colour (checked by adding
    `#123456` to a component).
- RESOLVED 2026-11-24: `apps/api/test/realtime.test.ts` "the periodic
  re-check ends what changed without the API (expiry, database changes)"
  (noted 2026-11-24, A-203). **The cause was in the application**:
  `RealtimeService.revalidateAll()` returned at once, doing nothing, while a
  pass was already running (the 30 s timer's). That pass could have checked
  the sockets before the test's database change, so the test's call was
  silently lost and the test then only waited 3 s. The same could happen in
  production: a change committed during a running pass waited for the next
  timer tick. **Fix**: a call during a running pass now waits for it and
  then for one more pass, shared by every caller who asked meanwhile
  (`pass` / `nextPass`); `revalidateAll()` resolves only after a full pass
  that started after the call. The test awaits it and then waits for the
  state (the three disconnects, `eventually(..., 15 s)`), not for a time. A
  new test, "a re-check asked for while one is running is never lost",
  holds the first pass open and checks the order of the passes. Evidence: 50
  runs in a row green locally (`-t "periodic re-check"`, 50/50).
- RESOLVED 2026-12-06: the same test failed a second time, in `pnpm check`
  under full load (A-212 C). An `io server disconnect` reached the waiter's
  socket inside the 150 ms window, where the test checks that a database
  change alone ends nothing. **The cause was in the test.**
  - The app's own timer re-checks every socket every 30 s
    (`REALTIME_REVALIDATE_SECONDS`). A timer pass that fell into the window
    rightly ended the waiter, whose membership the test had just disabled.
  - It was not a second disconnect, so nothing happened to a waiter that
    should not have.
  - **Evidence:** an experiment (not committed) ran the test's scenario 200
    times in a row under load (the API suite running alongside), counting
    every pass of the timer:
    - At 30 s, 3 early ends in 200 runs (17 timer passes). At 5 s, 4 in 200
      (102 passes).
    - Each time a timer pass was in the window, and each was the right end
      (`NOT_FOUND`, one disconnect).
    - No socket was ever disconnected twice, the owner's never.
  - **Fix**, in the test only:
    - It first awaits a running pass, then holds the timer's passes with a
      spy until it asks for one itself. `afterEach` restores every spy.
    - It now also checks the kitchen's and the guest's sockets in the window.
    - The application is unchanged.
    - The same experiment with the hold: 0 early ends in 200 runs at 5 s
      (53 timer passes held), under load.

## Local database without Docker

```bash
# PostgreSQL 16 and Redis 7 installed natively
PGUSER=postgres bash infrastructure/postgres/init/01-roles.sh   # as a superuser
pnpm db:migrate        # or: pnpm db:migrate:offline
pnpm db:seed
```

## API tests

The **real application** (the same `createApp()` factory as `main.ts`) listening
on a loopback port, called over HTTP with supertest, connected to a freshly
migrated database **as the runtime role**. Nothing inside the application is
mocked. Only the edges are replaced: the e-mail provider (in memory, so tests
can read the mailed tokens), the object storage (in memory, so tests can see
what was written and when), the rate limiter (in memory by default) and the
clock (`TestClock`, which only moves forward).

`createTestApp({ database })` in `apps/api/test/support/harness.ts` builds all
of it. Each test file has its own database, named `tableflow_test_api_<name>`,
which never collides with the `packages/database` suites.

| File                      | What it proves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `auth-login.test.ts`      | login and the session cookie; identical answers for every failure reason; hash upgrade; lockout (sequential, after expiry, **a parallel burst gets exactly 10 evaluated**); a login overtaken by a password change gets no session; idle and absolute expiry; revocation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `auth-rate-limit.test.ts` | limits per e-mail and per IP, `Retry-After`; the e-mail key cannot be dodged by case or padding; forged `X-Forwarded-For`; trusted proxy; invitation limit per user; **fail open** when the limiter is down                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `auth-mfa.test.ts`        | enforcement by role; **every route reflected from the router is blocked while a factor is pending, except the reviewed few**; enrolment (also under concurrency); replay protection; window; recovery codes; second-factor lockout; encryption bound to the user                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `auth-password.test.ts`   | change (other sessions die, wrong current password counts towards the lockout); forgot (always 202, no enumeration, link in the fragment); reset (single use, 5 simultaneous: one wins, a weak password does not consume the token, sessions revoked)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `invitations.test.ts`     | create/list/revoke; escalation attempts; accept as new and as existing user; two simultaneous acceptances; identical answers for every invalid token; invitations die with their issuer's authority; cap per venue; expiry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `members.test.ts`         | role and status changes; escalation attempts; self-change; **last owner**, also when two owners demote each other simultaneously; a role removed mid-flight cannot be used once more                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `venues.test.ts`          | read and update; owner-only legal fields; platform-controlled fields are refused; `ETag` / `If-Match` (required, stale, two simultaneous edits: one wins); inactive venue; platform administration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `rbac.test.ts`            | **generated from the router**: every route has exactly one policy; the reviewed route table; for every `:venueId` route: no cookie 401, another venue's user 404, every role without the permission 403; platform administrator has no venue access                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `http.test.ts`            | CSRF origin check, CORS for one origin, security headers, request ids, the error envelope for every kind of failure, nothing sensitive in logs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `openapi.test.ts`         | the OpenAPI document contains every route; documentation is not mounted in production; `Secure` cookies and HSTS outside development                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tables.test.ts`          | create (table + code + image in one step, nothing left behind on failure), list, update and delete with `If-Match`, number reuse, open orders block deletion, the 500 cap, foreign table ids, two simultaneous creations and edits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `qr.test.ts`              | the token is stored and logged nowhere; image download (authorisation, headers, bytes); rotation with and without grace, "rotate now", revocation; sessions die with their code; `If-Match` (double click, two managers); really overlapping rotations; a commit whose answer was lost keeps the image; a role taken away mid-flight                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `guest-sessions.test.ts`  | scan and cookie; hash only; reuse and table switch; **one answer for every unusable code**; ordering paused; lifetime and no extension; session caps that evict the stalest idle session (per address, per code, never one with an open order, exact under a burst); IPv6 /64; rate limits narrowest-first; **fail closed** when the limiter is down; nothing in the logs; `__Host-` cookie                                                                                                                                                                                                                                                                                                                                                                                                            |
| `media.test.ts`           | announce, send, complete; **nothing uploaded is ever served** and no metadata survives; every refusal of the upload path (type, size, length, chunked, expired, cut off, foreign id, no session, wrong origin, wrong role); SVG, HTML, GIF, corrupt files and a decompression bomb are rejected and closed; pre-signed mode; **two API instances completing different uploads of one image: one write, and the stored file is the winner's**; one completion at a time; the bounded work queue (429); deletion racing completion; stale uploads; limits under a burst; paging                                                                                                                                                                                                                          |
| `menu-admin.test.ts`      | categories, products, modifier groups and modifiers: validation (a price is never a decimal or text), `If-Match` everywhere, exactly-what-changed audit entries, **a price change as its own audit entry**, references to unknown, deleted or foreign items, attaching and re-attaching groups, delete rules, limits, two simultaneous edits, a product never created in a category that is being deleted, an image deleted while it is being attached, a role taken away mid-flight, roles and tenants, version ETags are not cache validators                                                                                                                                                                                                                                                        |
| `guest-menu.test.ts`      | the guest menu shows exactly what is on offer and no internal field; hidden and deleted things leave no trace; sold out and "required group cannot be satisfied"; display order; tenant isolation; ETag, 304, `private`, `Vary: Cookie`; a guest gets only images the menu currently shows; rate limits and **fail closed**                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `guest-orders.test.ts`    | placing an order: server pricing, snapshots, numbering per business day (also a new day), audit, outbox; a client price refused; **price changed → 409 with new amounts**; every kind of unavailable product/modifier (sold out, off, hidden, deleted, foreign, unattached, group off); group rules; too large; paused/expired/rotated/revoked **while the order waits for the table lock**; a menu change in progress is waited for; **Idempotency-Key** (required, replay, conflict, 5 at once → one order, per session, replay after the order moved on); open-order caps (exact under concurrency, AUTO); busy database → 409 `busy_try_again` and the key reusable; orders + scans + QR rotation at once (no deadlock, no 500); AUTO acceptance; reading own orders only; fail-closed rate limits |
| `orders.test.ts`          | list/detail/filters/cursor, tenant isolation; the full happy path with history, events and versions; `If-Match`, stale version, no-op; invalid transitions; **every role's rights**; reasons; **4 confirms at once → exactly one**; confirm vs cancel at once; a change committed between read and CAS; demotion / removal mid-change; acknowledge (AUTO only, PENDING refused for every role, once, event, no history); rate limit                                                                                                                                                                                                                                                                                                                                                                    |
| `health.test.ts`          | liveness; readiness reports PostgreSQL and Redis and answers 503 when one is down                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `unit/*.test.ts`          | MFA secret encryption, both rate limiter implementations (the Redis one against a real Redis, skipped when none is reachable), the policy guard in isolation, ETag and `If-None-Match` parsing, the storage port contract for both adapters (with hostile keys), **the S3 adapter against an in-process S3 server** (real SDK and presigner; the fake checks checksums and signed headers but verifies no signatures), **the image pipeline** (formats, EXIF and GPS removal, orientation, polyglots, bombs, truncated files, the loader allow-list) and its bounded work queue, QR rendering, client address keys (IPv4, IPv6 /64, mapped), rate limit overrides                                                                                                                                      |

Concurrency tests are deterministic where it matters: either N real parallel
requests with an exact expected outcome ("exactly one succeeds"), or a test
holding a row lock until the request under test is observably parked between
its read and its write (`waitForBlockedStatement`).

The security-critical tests were checked by mutation: removing each guard in
the code (the hash check at login, the lock condition of an attempt
reservation, the secret check at enrolment, the invitation revocation, the
version check, every condition of "is this code / this session usable", the
table lock, the re-check under the lock, each rule of session eviction, the
first-refusal rule of the rate limiter, the IPv6 reduction, ...) makes at least
one test fail. Two mutants were equivalent by construction (a guest cookie is
never even resolved on a staff route, and the other way round).

Phase 4 was checked the same way with 99 mutants over the image pipeline, the
media and menu services, the guest menu, the HTTP helpers, the S3 adapter and
the SQL of the fourth migration. Three survived at first and exposed tests
that did not prove their claim (a group re-attached in the position it had, the
finality of READY, the lock between attaching and deleting an image); those
tests were strengthened. Three are equivalent by construction (a modifier of a
deleted group is itself deleted; Express answers the same 304 the route
answers; the SDK signs `Content-Length` with or without being told to).

Phase 5 was spot-checked with 12 mutants over the order services, the
idempotency store and the error mapping (price check, session re-check, table
lock, idempotency hash, role rule, reason rule, the version in the CAS, guest
ownership, acknowledging PENDING, the busy-error mapping, the DST rule of the
business day). One survived and exposed a missing test (a change committed
between reading an order and the CAS, with the status unchanged); the test was
added. One is equivalent: the open-order cap's "PENDING" clause is implied by
"not yet acknowledged", since only accepting an order acknowledges it; it is
kept as a defence. `packages/shared` pricing and business-day rules are
property-tested (the DST property fails when the fix is removed).

## Phase 6: realtime, worker, web

- `packages/database/test/worker.test.ts`: the worker role holds no privilege
  on any relation and can call nothing but its functions; claim order,
  fairness across venues, one relay at a time, marking; escalation (per venue
  threshold, inactive venues, once, concurrent workers, visibility); retention
  (sessions deleted or anonymised, idempotency keys, outbox purge without
  holes); no worker function takes a time.
- `apps/api/test/realtime.test.ts`, `events.test.ts`, `realtime-e2e.test.ts`:
  handshake (cookie, MFA, membership, venue, origin), rooms decided by the
  server, nothing leaks to other venues or guests, revocations end sockets,
  the re-check does not extend a session, catch-up paging and `reset` (also
  for a hole in the middle), and order -> outbox -> worker -> Redis -> socket
  end to end.
- `apps/worker/test`: relay order and at-least-once (Redis down: nothing is
  marked), two relays at once, jobs and their metrics.
- `apps/web/src/lib/*.test.ts`: board state (versions, escalations, alarm),
  sync (gaps, multi-page catch-up with the real `lastSeq` contract, reset,
  reload threshold, serialisation, stop), `?next=` safety (property test),
  every error code translated, no text calls an order a receipt.

### End-to-end (Playwright, axe)

`pnpm test:e2e` (in `apps/web`: `pnpm e2e`) prepares a fresh `tableflow_e2e`
database (migrated and seeded) and flushes Redis database 5, then starts the
real API, the real worker and a production build of the web app, and drives
Chromium as a tablet (1180x820, touch). Specs:

- sign-in: accessible page, wrong password, `?next=` round trip, signing out
  offline does not pretend, the owner in with a password alone, turning the
  optional second factor on in "Moj račun" (QR, codes shown once), the next
  sign-in asking for it, a recovery code working once, and turning it off with
  the password and a current code (A-192);
- board: a guest order appears live and is moved to DELIVERED while the
  guest sees each status; rejection with confirmation; a waiter cannot cancel
  a started order; the alarm after the venue threshold and the escalation
  badge; offline and catch-up; two tablets, a stale action refused with an
  explanation and the card corrected.

Every page state of interest is checked with axe (WCAG 2.2 A/AA tags).
`E2E_NEXT_DEV=1` runs the same against `next dev` (React StrictMode); CI runs
both. In that mode a global setup (`e2e/warm-up.ts`) first requests every page
of the app once, four at a time, so `next dev` compiles them before the first
test instead of inside it; it asserts nothing and skips no test. CI caches the
Playwright browser by Playwright's version (the system libraries are still
installed on every run).

Phase 6 was spot-checked with 13 mutants over the worker functions, the
handshake, catch-up, the re-check and the board logic. Two survived: an extra
table grant to the worker role (equivalent: the migration revokes all table
privileges from that role at the end; a new test now catches such a grant
in any later migration), and dropping the early `//` and backslash check of
`?next=` (equivalent: the URL check right after it rejects the same inputs).
The end-to-end suite itself found two real defects during development: an
escalation (same version) was ignored by the board, and the board never
loaded under React StrictMode (found by the reviewer, confirmed by running
the old code against `next dev`).

## Phase 7: guest UI

- `apps/web/src/lib/guest/guest.test.ts`: basket (merging, limits, defensive
  reading of storage, property test), pricing with the shared rules (sold out
  products and modifiers, broken choices), the request never carries a
  price, the pending order and what a failure means, server refusals,
  languages, texts ("pay the waiter, not a receipt").
- `packages/api-client/src/client.test.ts`: success, error envelope, network
  failure, response headers.
- API: guest response schemas are contract-tested; `guest-sessions.test.ts`
  covers `other_table` and `switchTable`.
- `apps/web/e2e/guest.spec.ts` (phone viewport, axe): scan to live status
  while the waiter moves the order; the token is out of the address bar
  before the session request; double tap; two guests at one table; price
  changed during checkout; product sold out during checkout; unknown and
  replaced codes; ended session; rescanning one's own table versus another
  table; a lost answer resolved as "already received"; a lost answer and a
  changed basket; another tab moving the browser to another table.

Phase 7 was spot-checked with mutants of the landing page, the pending
order, replay detection and the session re-check. One survived at first (the
token kept in the address bar until the end: the test only looked at the
final URL); the test now checks the address bar at the moment the token is
sent.

## Phase 8: administration UI

- `apps/web/src/lib/admin/admin.test.ts`: form checks with the shared
  schemas (field codes, refinements), the API's 422 field errors, changed
  fields (by value), translations kept, prices (property test: shown and
  parsed back), what the permission list shows, the order query, URLs and
  QR ETags, image type and size, uploads (no cookie to storage, cookie to the
  API, refusals and network failures), dates in the venue's zone.
- `apps/web/src/lib/account/account.test.ts`: the token in the fragment
  (only well-formed tokens), the new-password check.
- `apps/web/src/lib/messages.test.ts`: every validation code and venue
  status has a Croatian text; admin orders say "not a receipt".
- API: `contract.test.ts` checks every administration answer against its
  documented schema.
- `apps/web/e2e/admin.spec.ts` (desktop viewport, axe on every page and
  dialog): a manager sets up the second factor and administers the menu
  (a bad price stays in the browser, image upload, edit, sold out, hide with
  confirmation, the guest menu no longer shows it), tables and QR codes
  (create, replace: another code becomes active, pause), staff (only waiter
  and kitchen can be given, an owner cannot be touched, invitation accepted
  in another browser, password changed, member disabled, an invitation
  revoked), settings (legal data read-only for a manager, a concurrent change
  is explained) and orders (filters, history, rejecting asks first; the
  guest sees it cancelled). A waiter is refused; a platform administrator
  opens a venue (an invalid OIB is refused); forgotten and reset password.

The whole e2e suite (28 tests) runs on the production build and on
`next dev`. The first runs found real defects, now fixed: a stale version
used by a second click on a row (A-133), the settings result lost when the
form remounted, and the shared `Dialog` cancelling the order detail when the
confirmation opened (A-142). Unit mutants (cookie sent to storage,
changed-field comparison by reference, token format, price formatting) are
all caught.

## Phase 9: analytics and the audit log

- `packages/database/test/analytics.test.ts` (real PostgreSQL, worker role):
  marking (insert, status change, not other changes; also through the API
  role, which cannot write the table), the computation (counts, totals
  without cancelled orders, products, local hours checked against the
  database's own conversion), idempotence, a change committed during the
  computation keeps the mark, one rollup at a time, an order write is not
  held up by the worker's transaction, a failing day goes to the back,
  privileges and RLS. RLS, grants and drift tests cover the new tables.
- `packages/validation/src/reports.test.ts`, `packages/shared/src/money.test.ts`
  (average: property test against BigInt rational rounding).
- `apps/worker/test/jobs.test.ts`: the analytics job and its schedule.
- `apps/api/test/reports.test.ts`: analytics before and after the worker ran,
  empty days, 92-day limit and validation, permissions; the audit log (actor,
  no IP hash/user agent/guest session, filters, cursor, local days, other
  venue).
- `apps/web/src/lib/admin/analytics.test.ts`: periods in business days, hours,
  labels for every audit action.
- `apps/web/e2e/admin.spec.ts`: analytics after the worker aggregated today's
  orders (axe), a refused period; the audit log with filter and before/after.

Mutants of the migration (no `marked_seq` check, cancelled orders counted,
no mark on status change) are all caught.

## Phase 10: security hardening

- `apps/web/src/lib/csp.test.ts`: the policy (no inline scripts or eval in
  production, nonce, upgrade on https) and the nonce (128 bits, never repeated).
- `apps/web/e2e/security.spec.ts` (and a check in `admin.spec.ts`): a fresh
  nonce per response on every script tag, page and API headers, no stack in
  errors, and zero CSP violations on staff, guest and admin pages.
- `apps/api/test/rbac.test.ts`: every change is rate limited; report reads are;
  a platform route names a venue only for its floor plans (A-183).
- `apps/api/test/floor-plans.test.ts`: the life of a floor plan, who may do what,
  and that the module touches nothing else of a venue.
  `packages/database/test/floor-plans.test.ts`: what the database guarantees by
  itself (foreign keys across venues, immutable published versions).
- `apps/web/src/lib/floor-plan/floor-plan.test.ts`: the editor's geometry and
  reducer (snap, rotation, staying inside, resize, room size, undo/redo).
  `apps/web/e2e/floor-plan.spec.ts` (project `floor-plan`, 1280×800 with touch,
  and 1024×768): a platform administrator lays out a space, adds a table, drags,
  undoes, pinches and publishes; nothing moves once locked; a waiter sees the plan
  without controls; an owner has no editor; a waiting table looks different, with
  a legend and named tools. It writes the screenshots in `docs/design/screens/`.
- `apps/web/src/lib/board-tables.test.ts`: a table's state on the board (new,
  accepted for 15 minutes, free), new orders per space, tables off the plan;
  `sync.test.ts`: a floor plan event is told once, live or caught up.
  `apps/web/e2e/board-plan.spec.ts` (project `board-plan`, after `floor-plan`,
  1280×800 and 1024×768): a guest orders and the table lights up and counts; its
  panel accepts, rejects and marks a product sold out (and the guest can no
  longer order it); success is a toast that moves nothing; accepted tables are
  free again after 15 minutes (Playwright's clock); a table off the plan; a plan
  published by the platform shows on the open board without a reload; "Ponuda"
  focuses its title on touch, closes by X and by a tap outside; axe on each
  state. Screenshots 5-7 and 9.
- `apps/web/e2e/plan-journey.spec.ts` (phase d, same project): only what the
  specs above did not cover. The whole evening with the real guest pages on a
  phone (published, scan, order, the table lights up, the waiter's drag moves
  nothing, accept, the guest sees it live, free after 15 minutes); an owner is
  refused by the floor plan API (403, with the second factor); a platform
  administrator gets 404 for the venue's orders, members and events and sees no
  board; the board catches up on a plan published while its network was cut.
  Manual checks on real tablets: docs/PILOT.md.
- `apps/api/test/platform-setup.test.ts` (A-188): what the platform may set up
  (as PLATFORM in the audit, never a member) and what it never sees; the console's
  list and search, the overview with the last PLATFORM change only, and the
  platform's name in the owner's audit log. `rbac.test.ts` generates the 404s
  outside the setup permissions and "the owner's answer" within them.
  `apps/web/e2e/platform-console.spec.ts` (project `console`, 1280×800, after
  `board-plan`): the list and its search, the workspace's tabs, a price edited in
  the list, the overview naming the change, orders, analytics and audit URLs
  answering the 404, the owner's audit reading "Platforma (name)". Screenshots
  10-13.
- `apps/api/test/platform-staff.test.ts` (A-189): the platform's invitation (a
  link once, 7 days since A-212, mailed only when asked, not a member until accepted, an
  existing account accepts as itself), staff invitations unchanged, "Nova
  prijava" (7 days, single use, older links and sessions end, audited without
  the token), its fence (another venue, a platform administrator, a member of
  another venue: refused, nothing issued) and that only the platform may call it.
  `apps/web/e2e/platform-staff.spec.ts` (project `console`): add a waiter, the
  panel with QR and link once, the waiter sets a password on their own device,
  "Nova prijava" signs them out and a new password works. Screenshots 14-16.
- `apps/api/test/menu-copy.test.ts` (A-190): a copy with prices and images (new
  ids, new files with the same bytes, nothing referring to the source, the source
  exactly as before, a new price in the copy leaves the source alone, the menu
  version rises, one audit entry), without prices (0 and hidden), into a menu
  that is not empty (409, nothing changed), a failure in the middle (no row, no
  file, no version, no audit), platform only, unknown source, the venue itself;
  opening a venue twice with one id, and twice at once: one venue, one pending
  invitation, the first link dead. `apps/web/e2e/platform-wizard.spec.ts`: the
  whole wizard with a second send of step 2, and a wizard stopped half way
  finished from the workspace. Screenshots 17-20.
- `apps/web/e2e/onboarding-journey.spec.ts` (E5, project `console`): one test, a
  new venue from nothing to its first accepted order (wizard with a copied menu,
  the owner's password (no second factor, A-192), the floor plan published with its
  table, a waiter added by link, the board, a guest on a phone), checking at every
  step that the platform sees none of the venue's orders.
- The catalogue (A-194): `packages/database/test/catalog.test.ts` (the name
  key, one live name per key, pictures PENDING → READY only
  as WebP then immutable, an item shows only a READY picture, a product's
  origin set once and kept); `rls.test.ts` (no catalogue row seen or written
  without a context, as an owner, a manager or a disabled administrator; an
  active one reads and writes, never deletes); `concurrency.test.ts` (A-195: a
  membership and the platform flag at the same moment never both commit);
  `apps/api/test/catalog.test.ts` (CRUD, idempotent creates, If-Match, soft
  delete, pictures, audit with no venue, answers against their schemas, 403
  for a venue's staff and MFA_REQUIRED without a factor on all 11 routes);
  `apps/api/test/catalog-import.test.ts` (products price 0 and hidden, the
  category rule, the picture as a new file, skip and allowDuplicate, all or
  nothing, the key's replay and conflict, a double click and two tabs at once,
  tenants, setup's `unpriced`); `apps/web/e2e/platform-catalog.spec.ts`
  (project `console`: Hidra entered, added to two venues, priced differently;
  a guest sees it only once priced and shown; both overviews lead to the
  products without a price; the owner sees no catalogue). The wizard's
  refusal of a platform administrator's own address at `ownerEmail`:
  `platform-wizard.spec.ts`.
- `apps/api/test/guest-menu.test.ts`, caching (A-196): a guest of another venue,
  at the same menu version, never gets a 304 for this venue's tag, also on one
  phone that moves to the other venue's table; the reads of the board and the
  administration are `no-store` and never answer 304, whatever `If-None-Match`
  says. The first was checked against a mutant (the venue left out of the tag).
- `apps/api/test/platform-admin-membership.test.ts` (A-195): a platform
  administrator becomes a member by no path (the owner's invitation, the staff
  link, the first owner of "Dodaj kafić", accepting as a new or as the signed-in
  account, "Nova prijava"); the refused acceptance leaves the invitation unused
  and one audit entry with no venue; the database refuses it from both sides
  (TF017), for the runtime role and the owner role, and never revives a
  soft-deleted membership.
- `apps/web/e2e/redesign-shots.spec.ts` (A-191, project `shots`, last): not a
  test of behaviour; skipped unless `REDESIGN_SHOTS=<folder>` is set, then it
  writes the redesign's screenshots to `docs/design/screens/redesign/<folder>/`
  (staff on a 1366×1024 tablet, guests on a 390×844 phone; `REDESIGN_SETS` picks
  among auth, guest, board, admin, platform).
- `apps/web/src/lib/guest/search.test.ts` and the last test of
  `apps/web/e2e/guest.spec.ts` (A-191 b): the guest's search of the loaded menu,
  without diacritics ("cijedena" finds "Cijeđena naranča"), a count, a kind
  word and "Očisti pretragu" when nothing matches, axe clean, and no request
  sent for it.
- `apps/web/src/lib/contrast.test.ts`: the palette's contrast promises read
  from the tokens (text 4.5:1, control edges and the focus ring 3:1 on every
  surface).
- `apps/web/src/lib/admin/audit-labels.test.ts`: every audit action the API
  records has a Croatian family and verb.
- `apps/web/src/no-hardcoded-colours.test.ts`: the web app's CSS and code hold
  no colour of their own (hex, `rgb()`, `hsl()`); colours come from
  `@tableflow/ui`.
- `apps/api/test/http.test.ts`: `X-Frame-Options: DENY`, server timeouts.
- `apps/api/test/chaos.test.ts`: starts its own `redis-server`, kills it in the
  middle of the service, checks orders are still taken, events wait and are
  delivered once Redis is back, `/ready` reports it. Skipped locally without
  `redis-server`; CI installs it and fails if it is missing.
- `pnpm load` (`load/run.ts` + `load/orders.k6.js`, k6 on PATH or `K6=`): fresh
  database `tableflow_load`, real API and worker, a burst of 50 simultaneous
  orders then 3 minutes of service with 5 waiters; then the integrity checks
  (outbox drained, orders = what k6 saw, no number gaps, analytics agree).
  `GUESTS` and `SERVICE_DURATION` change the size. Weekly in CI
  (`.github/workflows/load.yml`). Results: A-154.
- `pnpm --filter @tableflow/web check:bundle` after a build: no server secret of
  the build environment in the browser bundle (CI, after the e2e build).
  `check:bundle --image` (web image build, A-177): no connection URL, private
  key or assigned server variable in it.
- Secret scan: `gitleaks git .` over the whole history (CI: gitleaks action,
  `.github/workflows/secrets.yml`, on every push with no path filter).

## Phase 11: end-to-end and failure tests

`apps/web/e2e/failure.spec.ts` (tablet project; guests on a Pixel 7 context)
adds the failure scenarios the flow specs did not cover. Every scenario of the
specification, and where it is tested end to end (real web, API, worker,
PostgreSQL, Redis; nothing mocked):

| Scenario                                                      | End-to-end test                                                                                                                                                                                                                                   | Lower levels                                        |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| QR -> menu -> basket -> order -> waiter accepts -> guest live | `guest.spec` "scan, choose, order..."; `board.spec` "a guest order appears live..."                                                                                                                                                               | `realtime.test`, `guest-orders.test`, `orders.test` |
| Two guests at table 7, separate orders                        | `guest.spec` "two guests at table 7..."                                                                                                                                                                                                           | `guest-orders.test`                                 |
| Double tap on "send order"                                    | `guest.spec` "a double tap sends one order"                                                                                                                                                                                                       | idempotency in `guest-orders.test`                  |
| Waiter double tap                                             | `failure.spec` "a waiter double-tapping..." (one request sent; two tablets at once: one transition, one event)                                                                                                                                    | `orders.test`; CAS in database `concurrency.test`   |
| Price changed during checkout                                 | `guest.spec` "a price that changes during checkout..."                                                                                                                                                                                            | `PRICE_CHANGED` in `guest-orders.test`              |
| Product becomes unavailable                                   | `guest.spec` "a product that sells out..."                                                                                                                                                                                                        | `PRODUCT_UNAVAILABLE` in `guest-orders.test`        |
| Expired session (guest)                                       | `failure.spec` "an expired guest session..." (phone stops before sending, server refuses a stale cookie, nothing stored, scanning again works)                                                                                                    | `guest-sessions.test`, `guest-orders.test`          |
| Expired/revoked session (staff)                               | `failure.spec` "a session revoked mid-shift..."; `sign-in.spec` "a staff page without a session..."                                                                                                                                               | `auth-login.test`                                   |
| Unauthorised access to another venue                          | `failure.spec` "another venue..." (board and admin refuse; API gives the same 404 as for a missing venue); "a guest cannot read another guest's order"; "a waiter disabled mid-shift"; `admin.spec` "a waiter is not let into the administration" | generated tenant tests in `rbac.test`               |
| Expired/rotated QR                                            | `failure.spec` "a replaced code stops working at once..." (without grace; with grace until it runs out); `guest.spec` "an unknown or replaced code..."; `admin.spec` "tables: ... replace the QR code"                                            | `qr.test`, `tables.test`, `guest-sessions.test`     |
| Network interruption                                          | `board.spec` "offline..."; `failure.spec` "realtime blocked..." (15 s polling), "the guest phone loses the network..."; `guest.spec` "a lost answer..."; `sign-in.spec` "signing out without a network..."                                        | `chaos.test` (Redis down)                           |
| Duplicate order                                               | `guest.spec` "a lost answer: ... never sent twice", "a lost answer, then the basket changed..."                                                                                                                                                   | `IDEMPOTENCY_CONFLICT` in `guest-orders.test`       |
| Two waiters, stale action                                     | `board.spec` "two waiters: a stale action is refused..."                                                                                                                                                                                          | `VERSION_CONFLICT` in `orders.test`                 |

Run: `pnpm e2e` (production build) and `E2E_NEXT_DEV=1 pnpm e2e` (React
StrictMode, development checks). The failure spec can be repeated on the same
data (`pnpm exec playwright test failure.spec.ts --repeat-each=3`); the flow
specs use the seeded tables and need `e2e/prepare.ts` before each run (as
`pnpm e2e` does). Offline tests use `cuttableNetwork()` (A-159).

## Phase 12: deployment

- `packages/database/test/ops.test.ts` (database project): `inspectDatabase()`
  (no history, a complete release with real orders, a missing and an unknown
  migration, RLS switched off, an order-number counter behind its orders,
  snapshot comparison), `libpqEnvironment()` (no password on a command line),
  `restoreDrill()` (dump, restore into a new database, verify, compare, drop;
  needs `pg_dump` 16+, skipped locally without it, required in CI) and
  `bootstrapPlatformAdmin()` (unusable password, hashed one-time token that the
  database's reset function accepts once, audit row, refusals).
- `apps/api/test/session-cookie.test.ts`: over HTTPS the staff cookie is
  `__Host-tf_session` (Secure, `Path=/`, no Domain); only that name is read
  by `/auth/me`, by the handler that resolves the session again and by the
  realtime handshake; sign-out clears it; with `COOKIE_DOMAIN` the prefix is
  not used.
- `packages/config/src/env.test.ts`: TLS rules for database and Redis URLs in
  staging and production (API, worker, tooling).
- **E2E against the packaged services**: `pnpm --filter @tableflow/web
e2e:artifacts` packages api, worker and web exactly like the images
  (`scripts/package-service.sh`) and runs the whole Playwright suite against
  them (`E2E_ARTIFACTS=1`). Also in CI.
- **Images** (`.github/workflows/images.yml`, CI only): build, Trivy, boot,
  migrate with the `ops` image, `pnpm smoke`.
- **Smoke test of a deployment**: `pnpm smoke --api <origin> --web <origin>`
  (DEPLOYMENT.md).

## Phase 13: production readiness

- `apps/api/test/email-smtp.test.ts`: the SMTP adapter against a local
  `smtp-server` with a throwaway CA (generated with `openssl` at run time):
  STARTTLS required, implicit TLS, certificate verification, authentication,
  retries on 4xx and connection loss, no retry on 5xx, errors without the
  recipient or the server's text.
- `packages/database/src/crypto/mfa-envelope.test.ts` and the rotation block
  of `packages/database/test/ops.test.ts`: v1 and v2 envelopes, wrong key,
  tampering, `ops reencrypt-mfa` (rewritten, already current, unreadable,
  the API role still cannot swap a confirmed secret).
- `apps/api/test/venue-pause.test.ts`: the venue switch (ORDERING_PAUSED on
  scan and order, audit, roles, per-venue, table pause survives); e2e
  "ordering: stopping it for the whole venue" in `apps/web/e2e/admin.spec.ts`.
- `apps/api/test/metrics.test.ts`, `apps/worker/test/metrics.test.ts`:
  metrics move with real traffic, labels carry no ids or addresses, the
  endpoints. `apps/api/test/alerts.test.ts`: every metric an alert rule uses
  exists, every runbook it names exists.
- `apps/api/test/unit/telemetry.test.ts`: tracing off without an endpoint,
  refused over http outside development, spans scrubbed. The export path
  was verified by hand against a local OTLP collector on the packaged API
  (spans arrived with route patterns, SQL placeholders and Redis command
  names only; no URL, address, user agent or secret).
- `packages/shared/src/error-reporting.test.ts`: DSN parsing, scrubbing,
  stack frames, the envelope (no request data), the per-minute cap, delivery
  failures and timeouts never throw. `apps/api/test/error-reporting.test.ts`:
  an unhandled error is reported once with route pattern and request id;
  expected outcomes are not. Worker: dead letters and relay outages are
  reported once (`jobs.test.ts`, `relay.test.ts`).
- `packages/database/test/user-privacy.test.ts`: pseudonymisation (identity,
  credentials, factor, sessions, memberships removed; history kept;
  invitations; idempotent; last owner and last platform administrator
  refused) and the export (no secrets).

## A-212 part A

- `apps/web/e2e/a212.spec.ts` (project `a212`, last, after `console`; alone on
  a fresh seed with `pnpm exec playwright test --project a212 --no-deps`): a
  platform administrator lands on `/platform` and `/venues` sends them there;
  "Dodaj više" and "Dodaj još jedan" (numbers, copied capacity and area, a
  repeated range only fills the gaps, each table with an active code);
  pictures of an upright bottle, a wide picture and none in the admin, the
  guest's list, sheet and basket and the catalogue; every note the board plays
  is recorded: nothing while the sound is off, the chime's two sine notes for a
  new order once it is on. Screenshots go to
  `docs/design/screens/a212/<A212_SHOTS or run>/` (not committed).
- `packages/shared/src/table-numbers.test.ts`: the next number keeps the format
  (05 → 06, 9 → 10, A3 → A4, "Šank" → "Šank 2"), skips taken ones (property
  test), and ranges (format, order, at most 50, length).
- `apps/api/test/tables.test.ts` ("batch"): the copy, the format, no table
  yet, idempotency (two identical requests at once make one table; a replay
  leaves no image behind; the same key with another body is 422), ranges with
  skipped numbers, refused ranges, the key and the permission.
- `apps/api/test/platform-staff.test.ts`: links of 7 days (invitation, "Nova
  prijava"); "Pošalji novi link": the old link stops, the new one works, one
  audit entry without the token or the address, never for an accepted
  invitation, an expired one may be renewed, staff reissues are mailed, a
  waiter is refused, another venue's is not found.
  `packages/database/test/rls.test.ts`: the database refuses a login link
  longer than 7 days.
- `apps/web/src/lib/alarm-sound.test.ts`: both sounds are silent while the
  sound is off; the chime and the alarm differ in waveform, notes, rhythm and
  loudness. `apps/web/src/lib/board.test.ts` (`arrivals`): no chime for what
  is there when the board opens, one per new unattended order, none for an
  order already dealt with, both of two orders a reconnect brings.
- `apps/web/src/lib/navigation.test.ts`: the home of a platform administrator
  and of everyone else, a safe `?next=` first.

## A-212 part D

- `apps/api/test/empty-table.test.ts`:
  - **The idle limit**, with the test clock:
    - 29 minutes twice is alive, 31 is 401 `SESSION_EXPIRED` with
      `details.reason: "idle"`, and the cookie is cleared;
    - nothing is written to the session row;
    - the same phone scans again and orders (no address is blocked).
  - Activity every 25 minutes keeps the session until its lifetime (3 hours),
    which still ends it, without a reason.
  - The venue's setting (10 → ends after 11 minutes):
    - 9 and 181 are 422;
    - the database CHECK refuses 9;
    - a waiter may not change it.
  - **An order in play keeps an idle session**, and once it is rejected idle
    ends it.
  - The realtime re-check (`touch: false`) does not move `last_seen_at` and
    still reports idle.
  - **"Nema nikoga za stolom"**:
    - only the sending session ends, with `ended_reason` and one
      `guest_session.ended` audit entry naming the order and the waiter;
    - a neighbour at the same table keeps their session and their pending
      order;
    - the guest's 401 says `nobody_at_table`;
    - the same phone scans again and orders.
  - Another code ends nothing; a second rejection of an ended session writes
    no second entry.
  - An accepted order needs the staff note (A-04) with this code too.
  - The database refuses `ended_reason` on an active session and an unknown
    reason.
- `apps/api/test/guest-sessions.test.ts`: `last_seen_at` is written at most once
  a minute (was 5 minutes).
- `packages/database/test/rls.test.ts`: the reviewed column grants of `venues`
  include `guest_session_idle_minutes`. The schema drift test covers the new
  columns and CHECKs.
- `apps/web/src/lib/guest/guest.test.ts`: the guest sentence of
  `NOBODY_AT_TABLE`.
- `packages/validation/src/primitives.test.ts`: the idle limit's range and
  type.

## A-212 part B

- `apps/api/test/table-ordering.test.ts` (`PUT …/tables/:tableId/ordering`):
  - a waiter pauses a table: the seated guest keeps the session, reads
    `orderingEnabled: false` and gets 409 `ORDERING_PAUSED`, a new scan too;
    resumed, the guest orders again;
  - each change is audited as the waiter and writes one `table.changed`;
  - the state already asked for is answered unchanged and writes nothing,
    even with an old ETag;
  - If-Match is required (422), a stale one is 409 `VERSION_CONFLICT`;
  - only `{ orderingEnabled }` is accepted;
  - a waiter still may not `PATCH`, delete or deactivate a table;
  - the kitchen is 403, the platform and another venue 404, a waiter demoted a
    moment ago 403;
  - a management `PATCH` writes `table.changed` too.
- `apps/api/test/unit/placement.test.ts`: where a new table lands (beside its
  model, near the others, the middle of an empty plan, never on a wall, the
  bar or a table, the zone "Novi stolovi" made once and grown, the element
  limit) and a property test: wherever it lands, the document is valid and
  nothing is within 40 cm.
- `apps/api/test/floor-plans.test.ts`, "a table made in "Stolovi i QR" is on
  the floor plan at once": one table, a batch ("Dodaj još jedan" beside the
  copied table), the area chooses the plan, the draft follows, an open
  editor gets 409, audit and events. A deleted table leaves the published
  plan as a new revision.
- `packages/shared/src/permissions.test.ts`: the matrix row
  `table.ordering: OWNER MANAGER WAITER -`, not for the platform.
- `apps/api/test/rbac.test.ts`: the generated route snapshot has the new route
  with `permission(table.ordering)` and its rate limit.
- `packages/shared/src/realtime.test.ts`: `table.changed` goes to staff only.
- `apps/web/e2e/a212-db.spec.ts` (Playwright project `a212`): the screenshots
  of parts D and B. The guest's session left idle; "Nema nikoga za stolom"
  from the waiter's dialog and on the guest's phone; a table made in
  "Stolovi i QR" appearing on the waiter's plan without a reload; pausing and
  resuming from the table's panel, and the guest's paused menu. With
  `A212_DEBUG=1` it logs the guest phone's requests and console.
  - **OPEN (seen once, 2026-12-05):** in one of four full runs, the first scan
    of this spec stayed on "Otvaramo meni…" for more than 10 s. The menu
    page's shell was already drawn (venue, table), but the address was still
    `/t` and the menu was still loading. Not seen again in two full runs and
    three runs of the project, with the guest's requests logged. The scan
    page's code is unchanged by A-212. If it comes back, the `A212_DEBUG`
    log shows which request hung.
  - **RESOLVED 2026-12-05 (first CI run of D+B):** the idle screenshot test
    reloaded a guest page that was still open. The open page's own next
    request (the server's re-check of its realtime connection, then the
    session check) was the first to hear "idle". The API says why only once
    and clears the cookie with it, so the reload read no session and showed
    the general sentence. The app was right (the open page is the one told).
    The test now leaves the page before the session goes idle and opens the
    menu again, as a guest coming back to a phone does.

## A-212 part C and the small items before it

- `packages/shared/src/order-state.test.ts`, `permissions.test.ts`: the state
  machine with CONFIRMED → DELIVERED, every (from, to) pair, and per role who
  may make it (owner, manager, waiter; not the kitchen).
- `packages/shared/src/order-flow.test.ts`, `table-state.test.ts`: no time
  limit on the board; the single-order route still only accepts or cancels.
- `packages/database/test/table-finished-migration.test.ts`: the migration on
  a database with orders from before it. Accepted orders already off the
  board are delivered (one version step each, by SYSTEM, IN_PREPARATION
  through READY); waiting ones, ones accepted a moment ago and finished ones
  are untouched; the days are marked for analytics; the temporary list is
  gone; a direct CONFIRMED → DELIVERED works afterwards. The drift test
  covers the new index.
- `apps/api/test/table-finish.test.ts` (`POST …/tables/:tableId/finish`):
  three guests, two accepted orders and one waiting. The accepted ones are
  delivered, two sessions end with `table_finished` and the guest reads it,
  the one waiting keeps its session. Also: history, audit (the waiter; each
  session as SYSTEM), events in order, the Idempotency-Key (replay, another
  table refused, a new key finds nothing), an older order through READY,
  422 without a key, the kitchen 403, the platform, another venue and an
  unknown table 404, and the single-order route refusing DELIVERED.
- `apps/api/test/order-flow-regression.test.ts` (A-182): **changed on
  purpose** by a new part `finished` only ("Dovršeno" delivers the order, the
  guest is told `table_finished`, the board drops it, one history row, one
  `order.delivered`); everything it had before is identical.
- `apps/api/test/empty-table.test.ts`: the absolute limit (`lifetime`, the
  cookie cleared, a new scan orders again), also with an order in play.
- `apps/api/test/orders.test.ts`, `tables.test.ts`, `guest-sessions.test.ts`:
  an accepted order stays on the board, blocks deleting its table and holds
  its session however long, until it is delivered.
- `apps/web/src/lib/board.test.ts`, `board-tables.test.ts`: one ticket per
  table, accepted per table, "Završeno" for the business day, a table
  accepted until "Dovršeno", "Prihvati" for a ticket (each order on its own,
  a failure named, the others accepted).
- `apps/web/src/lib/guest/guest.test.ts`: every reason a session ends has its
  sentence; the guest's steps with "Dostavljeno".
- `apps/web/e2e/a212-c.spec.ts` (Playwright project `a212`): the screenshots
  of part C. One table on the plan in its four states (also with less
  motion), the plan with a red and a yellow table, a ticket of three orders
  of two guests, one order "Prihvati" could not accept (its 409 is answered
  by the test so it stays on the ticket for the picture), "Dovršeno" with an
  order still waiting, "Završeno", the guest signed out after the delivery
  and the guest still waiting who sees "Dostavljeno". Also the slow opening:
  the first scan hangs, after 8 s "Učitavanje traje dulje nego inače." and
  "Pokušaj ponovno" opens the menu.
- The board specs (`board.spec.ts`, `board-plan.spec.ts`,
  `plan-journey.spec.ts`, …) accept through the table's ticket, and where they
  waited 15 minutes for a table to clear, they now see it stay accepted and
  press "Dovršeno".
- The stall on "Otvaramo meni…" of part B (above) stays **OPEN**; the guest now
  sees "Pokušaj ponovno" after 8 s instead of waiting without end.

## A-213 part A

- `apps/web/e2e/a213.spec.ts` (Playwright project `a212`, which runs
  `a21[23]*.spec.ts`, after `console`). Run it in the whole chain
  (`pnpm --filter @tableflow/web e2e`): its plan tests (8, and A-212 B and C)
  need the floor plan the earlier projects publish, so `--no-deps` on a
  fresh seed covers only 1–7. One test per item:
  1. a signed-in waiter and a platform administrator who open `/login` go on (`/venues`, a safe `?next=`, `/platform`); 2. on an emulated Pixel 7 by touch (CDP
     touch events): a tap on the sheet's "Dodaj" and a finger that slides
     18 px while it presses each add exactly one, and the page under the
     sheet does not move; 4. every figure of the overview and the analytics
     at 1440, 1024, 768 and 390 px: label and value never overlap; 5. the
     platform's search as one types (part, case, diacritics); 6. an order past
     the threshold shows "Čeka N min", never "Eskalirano"; 7. a tap shows no
     focus ring, Tab does, axe passes; 8. the board's plan on a tablet by
     touch: one finger only selects, a two-finger pinch zooms, "Vrati prikaz"
     puts it back; 9. the waiter stops ordering for the venue from the board
     (confirmation, banner), the seated guest is told and resumes; 10. the
     rings per table counted with the browser's clock moved on (one per new
     ticket, again past the threshold and every 2 minutes, none for a second
     order on the same ticket); 12. the owner's admin: price and sold out
     only, QR codes to view and print, read-only staff and settings, the live
     plan, no board link. Screenshots go to
     `docs/design/screens/a213/<A213_SHOTS or run>/` (not committed).
- `apps/web/e2e/admin.spec.ts`: the owner's pages (what is shown and what is
  not) and the platform setting a venue up in its workspace.
- `apps/web/src/lib/board.test.ts` (`ticketSounds`), `alarm-sound.test.ts`
  (the louder ring), `navigation.test.ts` (`showsVenuesLink`,
  `showsBoardLink`).
- API: `rbac.test.ts` (the matrix, its inline snapshot of every route),
  `platform-setup.test.ts` (search with diacritics; the owner gets 403 on
  setup), `platform-staff.test.ts` (only the platform invites and reissues),
  `empty-table.test.ts` (10-minute default, only the platform changes it),
  venue ordering and product price routes. Database:
  `two-roles-migration.test.ts` (refuses with retired roles; the
  development conversion counts them).

## A-213 part B

- `apps/web/e2e/a213-b.spec.ts` (project `a212`; its file name sorts before
  `a213.spec.ts`, so it turns the location check off again in `afterAll`).
  B16: the platform ticks "Konobar" for an owner in "Osoblje i prijave" and
  saves (stored `{OWNER,WAITER}`, primary `role` OWNER; no role ticked: no
  save); that owner sees "Ploča za konobare" and the board opens; an owner
  with OWNER only does not see it. B15 (Chromium's geolocation emulation on
  a Pixel 7): the platform turns the check on with the venue's point; a guest
  in the café sees one sentence and one button, taps "Dopusti lokaciju" and
  orders; a guest 3 km away is told so, the waiter's pass lets the table
  through and the guest orders after "Pokušaj ponovno"; a guest whose
  browser refuses gets the three illustrated steps and no send button. axe
  on each guest state. Screenshots `B16-*` and `B15-*` in
  `docs/design/screens/a213/<A213_SHOTS or run>/` (not committed).
- API: `members.test.ts` (B16: the union through `/auth/me`, only the
  platform changes roles, last owner with mixed roles, invitations with
  several roles, the database's sync and refusal of an empty set),
  `realtime.test.ts` (taking a role away ends the socket at once),
  `rbac.test.ts` (an OWNER + WAITER membership gets 403 exactly where
  neither role has the permission, generated per route; the union
  property; the route snapshot with the two new routes),
  `location-check.test.ts` (B15: off by default; only the platform turns it
  on, only with a position; ordering refused with `LOCATION_REQUIRED` until
  inside; outside, refused and vague do not count; asked once; a guest
  cannot claim to be inside; the staff's pass per table, audited, not the
  platform's; and the guest's coordinates found in no row of any table and
  no log line, after valid and invalid reports).
- Unit: `packages/shared/src/permissions.test.ts` (the union, property
  tests and a snapshot of OWNER + WAITER), `location.test.ts` (the radius
  arithmetic: zero, symmetry, triangle inequality nearby, metres north,
  inside/outside/unavailable, monotone in the radius),
  `packages/validation` (roles and the location body), web
  `lib/guest/location.test.ts` (refused vs unavailable, the exact text).
- Database: `schema-drift.test.ts` (enum lists and `double precision`
  allowed for these columns only), `rls.test.ts` (the runtime role may
  update the four location columns of `venues`).

## A-214

- `apps/web/e2e/a214.spec.ts` (project `a212`, last of the chain; alone:
  `--project a212 --no-deps a214`). Screenshots in
  `docs/design/screens/a214/<A214_SHOTS or run>/` (not committed).
  1. The product sheet on an **iPhone 15 in WebKit** (`webkit.launch()`:
     the job installs WebKit next to Chromium) and on a **Pixel 7 in
     Chromium**: the sheet starts at the top and is as tall as the small
     viewport (`svh` supported), "Dodaj" keeps ≥ 24 px from the bottom edge;
     the viewport shrunk by 80 px (the toolbar coming in) moves neither;
     one `tap()` adds, the page stays on the menu, and the toast's bottom is
     above the basket bar's top.
  2. Owner of one venue: straight to its administration, also from
     `/venues` and `/login`, no "Lokali", no board. Owner of two: the list,
     "Otvori narudžbe" nowhere, then only in the venue where they also wait
     tables. A waiter of one venue: the board. An owner-waiter of one: the
     administration with "Ploča za konobare".
  3. "Dovršeno": no dialog, the bar with "Poništi", the order still
     CONFIRMED during the 5 s, then DELIVERED with the toast; "Poništi":
     still CONFIRMED 6 s later; a 500 from the server: the reason and the
     orders back, never "je dovršen"; an order sent during the 5 s stays
     PENDING and its guest can still read it.
  4. The owner's overview counts and list of orders follow a guest's order
     and its acceptance without a reload ("Uživo").
  5. A new price (the owner's `PUT .../price`) changes the guest's menu card
     and basket without a reload; the old price is put back.
  6. The catalogue: one title, the sections, no results, the new-item
     dialog, no sideways scroll at 390 px; the platform's cookie has no
     expiry. 7. The top bar on `/platform`, the catalogue, the wizard, a
     workspace and `/account`; "Odjava" signs out. 8. A waiter's cookie
     still lasts days.
- **What the emulation cannot show (checked on a real iPhone only):** the
  tap zone of Safari's bottom toolbar (a tap there first shows the toolbar;
  no engine emulates that), the toolbar really coming and going while
  scrolling (the test shrinks the viewport instead), the difference between
  `svh`, `lvh` and `dvh` (in an emulated page they are all the viewport),
  `env(safe-area-inset-bottom)` and the home indicator (0 in emulation),
  and WebKit on Windows/Linux is Playwright's build, not iOS Safari.
- API: `platform-session.test.ts` (no `Expires` on the platform cookie,
  7 days for others, 30 min idle, 8 h absolute, a waiter unaffected, a
  promotion applies at once, `last_seen_at` once a minute),
  `table-finish.test.ts` (only the orders seen are delivered, a session that
  began during the hold stays, the body validated, idempotency with the
  body), `realtime-e2e.test.ts` (a new price reaches every guest of the
  venue as `menu.changed`, nothing more), `product-availability.test.ts`.
- Unit: web `lib/navigation.test.ts` (one venue → its page by role),
  `lib/board-finish.test.ts` (pending finishes shown done, the held time
  clamped), shared `realtime.test.ts` (`menu.changed` to the guests' room).

## A-215

- `apps/web/e2e/a215.spec.ts` (project `a212`; alone:
  `--project=a212 --no-deps a215`). A venue of its own (Coca-Cola;
  Macchiato and Kakao with optional milk; Čaj with a required kind and up
  to two extras; eight juices and Ledeni kakao last). Every scenario runs
  on an **iPhone 15 in WebKit** and a **Pixel 7 in Chromium**, by touch.
  Screenshots in `docs/design/screens/a215/<A215_SHOTS or run>/` (not
  committed).
  1. Coca-Cola: one tap adds (no dialog), "− 1 +" with "+" in the round
     "+"'s place, "−" on 1 takes it away and the focus returns to "+"; two
     quick taps on one spot add two, the visual viewport's scale stays 1.
  2. Macchiato: options under it, `aria-expanded`, "Bez" chosen and
     focused, "Dodaj · 2,00 €" adds the plain drink; then oat milk: tick
     and border, "Dodaj · 2,50 €", "Dodano: Macchiato (zobeno mlijeko)",
     "U košarici: 2", two basket lines.
  3. Čaj: nothing chosen in the required group; "Dodaj" says "Odaberite
     jednu opciju" at the group (tied by `aria-describedby`), focuses it,
     adds nothing; with an answer and two extras the third is off, the
     amount is the shared price.
  4. "×" closes without adding; "+" on a second drink closes the first, and
     the second stays where it was (±2 px).
  5. At the bottom of the list: a drink added in one tap; the last drink's
     "Dodaj" lies above the basket bar and adds in one tap.
  6. A new price while open changes "Dodaj" (the choice stays); sold out
     while open closes the options with the message, "+" off.
  7. The name opens the sheet; quantity and a note reach the basket.
     axe on the list, the open options and the required message; every
     control there ≥ 44 × 44 px.
- **What the emulation cannot show:** as for A-214 (Safari's toolbar tap
  zone, the toolbar coming and going, safe-area insets, Playwright's WebKit
  is not iOS Safari); in addition, whether a real finger's double tap is
  recognised as a zoom gesture before the page sees it (the test checks
  the zoom stays 1 and both taps add).
- Unit: web `lib/guest/choices.test.ts` (the default choice, toggling
  within min/max, a property check that toggling never leaves a selection
  the server refuses, the amount and a live price, sold-out options
  dropped, the confirmation's wording, the count and the line "−" takes).

## A-216

- `apps/web/e2e/a216.spec.ts` (project `a212`; alone:
  `--project=a212 --no-deps a216`), on a venue of its own whose Gemišt has no
  English name. Screenshots in `docs/design/screens/a216/` (not committed).
  1. An English browser: menu, basket, sending and tracking in English
     ("€2.50", "Tea", "Honey"), "Gemišt" in Croatian; the sent order in
     Croatian after a switch. axe on each page.
  2. The language menu: names, flags that load from our own origin, targets
     of 44 px, Escape gives the focus back, axe while open; to Croatian and
     back with the same address and basket; remembered over the browser's
     language after a reload; the cookie's content.
  3. A Croatian browser reads Croatian, a German one English, also on "scan
     the code".
  4. iPhone 15 (WebKit) and a 320 px phone: no sideways scroll.
  5. A waiter changes the language: the board and the offer in English, kept
     after a reload and on another device; the colleague who signs in next on
     the same tablet gets Croatian.
  6. A language chosen on the sign-in page goes to the account; a save that
     fails changes nothing and says so.
  7. The platform writes an English name, the count on "Pregled" goes, the
     owner reads it without an edit button, the guest sees it.
- Unit: web `i18n/choose-locale.test.ts` (weights, unsupported languages, a
  spoilt cookie, every page folder known as the staff's or the guest's),
  `lib/messages.test.ts` (**fails when a key of `hr.json` or `en.json` is
  missing in the other**; the same values in both, every plural written in
  both, no Croatian letters in English), `lib/format.test.ts`,
  `lib/guest/text.test.ts`, `lib/board-offer.test.ts`.
- API: `languages.test.ts` (`PUT /auth/locale`, e-mails in the recipient's
  language, the names an order keeps, catalogue import and menu copy with
  every language, the count of untranslated products).
- Specs with a Croatian text run with `locale: 'hr-HR'` (the Playwright
  config); a browser a spec launches itself must be given it.

## A-217

- **The rehearsal of production**, `bash infrastructure/rehearsal/rehearsal.sh`
  (Docker, ports 80 and 443 free; needs no account): DEPLOYMENT.md, section 13.
  Run it after a change of `infrastructure/production/`, the Dockerfile, the
  configuration or the backup. Not in CI: it takes the images, ten containers
  and several minutes.
- `shellcheck` on every script of `infrastructure/`, also in CI:
  `docker run --rm -v "$PWD:/mnt" koalaman/shellcheck:stable -x -P SCRIPTDIR infrastructure/*/*.sh`.
- Unit: `packages/config` (Redis without TLS only as a container of the same
  server, `SMTP_TLS=none` refused outside development, port 6543 refused for
  migrations, the backup settings), `packages/shared/src/error-reporting.test.ts`
  (**what must never leave**: password, token, guest note, location, e-mail,
  phone, IP, in the message, the causes, the properties and the stack),
  `apps/web/src/lib/client-errors.test.ts` (the pattern of a page),
  `packages/database/src/ops/provision.test.ts` (the SCRAM verifier against RFC 7677) and `backup.test.ts` (a dump that broke off is no backup).
- API: `error-reporting.test.ts` (`POST /client-errors`), `rbac.test.ts` (the route).
- Against real servers of our own, on request:
  `docker compose up -d mailpit minio`, then `TEST_S3_ENDPOINT=http://127.0.0.1:9000
TEST_MAILPIT=127.0.0.1 pnpm vitest run apps/api/test/unit/local-services.test.ts`.
- The Images workflow boots and smoke-tests on PostgreSQL 17, the CI workflow
  tests on 16.
- `infrastructure/server/setup.sh` was run twice on Ubuntu 24.04 with systemd (a
  privileged container): sign-in with a key works, root and passwords are
  refused, and fail2ban bans another address after five attempts. Not
  testable there: the swap file and a restart after a kernel update.

## A-218

- `apps/web/e2e/a218.spec.ts` (project `a212`; alone:
  `--project=a212 --no-deps a218`), on a venue of its own. Screenshots in
  `docs/design/screens/a218/` (not committed).
  1. `/privatnost` and `/uvjeti` without signing in, Croatian and English: the
     draft notice, the company data from the settings, "nije upisano" for the
     address the test leaves unset, the retention period of the settings (21 days
     in the tests, so that a written "30" would fail). axe.
  2. The links under the menu, at the location question and on the sign-in
     pages; no sideways scroll at 320 px; the café's own data after a scan.
  3. No picture: the icon of what it is, on the menu, in the product, in the basket.
  4. Proposed English names: nothing saved until confirmed; corrected; a
     category; a name with an unknown word is marked.
  5. Table stands: in the order of the numbers, four to a sheet, two A4 pages
     in the printed PDF; tables without a code or whose code does not load are
     named and get no stand.
  6. Both guides: one A4 page each, every picture loaded, nothing cut.
- Unit: web `lib/legal/legal.test.ts`, `lib/product-icon.test.ts`,
  `lib/platform/english-names.test.ts`, `lib/platform/guides.test.ts` (**what a
  guide quotes must be written on the screen exactly so**: a changed button
  text fails it).
- `apps/web/e2e/guide-shots.spec.ts` is not a test: it makes the guides' pictures
  (`apps/web/public/guides/`, committed) from a made-up café. After a change of
  the board, the sign-in page or the owner's administration:
  `GUIDE_SHOTS=1 pnpm exec playwright test --project=shots --no-deps guide-shots`.

## A-219

- `apps/web/e2e/a219.spec.ts` (project `a212`; alone:
  `--project=a212 --no-deps a219`). Screenshots in `docs/design/screens/a219/`
  (not committed).
  1. Both legal pages, Croatian and English, at 320 px and 1280 px: no sideways
     scroll, axe; orders and staff records without a period, notes with the one
     of the settings.
  2. A picture is uploaded to a venue's product and to a catalogue item with
     nothing to tick; the audit log has no entry about a confirmation.
- Unit: config `env.test.ts` (`loadLegalEnv`: staging and production without
  company data name the variables only; a wrong OIB or e-mail; the same periods
  as the worker), web `lib/legal/legal.test.ts` (**the only numbers on the legal
  pages are those of the settings**; no invented period in `docs/legal/`).
- The rehearsal starts the production image without company data and with a
  wrong OIB: it must stop by itself and print no value.

## A-220

- `packages/database/test/catalog-rights-migration.test.ts`: the migration on
  rows written before it. Every row is the same afterwards, value for value and
  not even rewritten (`xmin`); a picture without a note can then become READY,
  still only as WebP; the old note of a READY picture still cannot be changed.
- `apps/api/test/catalog.test.ts`: a product with a picture is saved without the
  field; no answer, stored row or audit entry has it; a request that sends it
  is refused; a picture with an old note is used as any other and keeps it.
- `apps/web/e2e/a220.spec.ts` (project `a212`; alone:
  `--project=a212 --no-deps a220`): the catalogue's form at 320 px and 1280 px.
  Screenshots in `docs/design/screens/a220/` (not committed).

QR codes for the print shop (A-221):

- `apps/api/test/unit/qr-export.test.ts`: the stored PNG gives back every module of
  the code; SVG, PNG and sticker are decoded again; the CSV and the instructions.
- `apps/api/test/qr-export.test.ts`: exactly the tables with a working code, each
  picture opens its own table, no token in names, texts, logs or the audit
  log, who may export, the rate limit.
- `apps/web/e2e/a221.spec.ts` (project `a212`; alone:
  `--project=a212 --no-deps a221`). Screenshots in `docs/design/screens/a221/`
  (not committed).

Night mode (A-222):

- `apps/web/src/lib/contrast.test.ts`: both palettes against WCAG 2.2 AA; every
  colour has a night value; the two night blocks are equal and for the screen only;
  no colour outside the tokens.
- `apps/web/src/lib/theme.test.ts`: which pages have a night mode, what the cookie
  may hold, how long it lasts.
- `apps/web/e2e/a222.spec.ts` (project `a212`; alone:
  `--project=a212 --no-deps a222`): the switch and its memory, "Automatski" with
  Playwright's `colorScheme`, the colour of every frame from the first one of a
  load, axe in both themes for the menu, the basket, the order and the board, the
  three states of a table, "nije povezano" in the dark, and light paper. Screenshots
  in `docs/design/screens/a222/` (not committed).

The order screen follows the status (A-224):

- `apps/web/src/lib/guest/guest.test.ts`: the heading and line for every status,
  in Croatian and English (accepted also for an order in preparation or ready;
  delivered and cancelled keep the thanks).
- `apps/web/e2e/a224.spec.ts` (project `tablet`, guests on a Pixel 7, tables of
  its own): in Croatian, the waiter accepts and the heading, the line and the
  pill change live; in English with the socket blocked, the 15 s poll brings
  the same change. No reload in either.

Signing out (A-224 B):

- `apps/web/src/lib/sign-out-state.test.ts`: a session read that started
  before "Odjava" or while it ran never ends the signed-out state; one that
  started afterwards and found a session (signed in again) does; a failed
  sign-out leaves the person signed in.
- `apps/web/e2e/sign-out.spec.ts` (project `tablet`, people of its own), in
  both e2e modes: "Odjava" from the administration, the board and the
  platform ends on `/login` without `next`; a protected page opened
  afterwards asks with `next`; and "Odjava" during the landing redirect of
  "/venues", held by the test so the race happens every time (it ended on
  `/login?next=…admin` before the fix, 3 of 3 in `next dev`).
- `sign-in.spec.ts`: waits for the landing page before "Odjava", expects the
  plain `/login`, and puts the demo owner back without a second factor in
  `finally`, so a failure halfway does not send the owner's later sign-ins
  in other specs to `/login/mfa` (what turned one fault into four in A-224).
  The other specs that change a person (password, second factor, language,
  theme) use people of their own; the theme lives in a cookie of the context.

Deleting an image while it is completed (A-224 C):

- `apps/api/test/media.test.ts`, "deleted after the completion read its row and
  before it read the file": the whole deletion runs at that moment every time,
  and the completion answers 404. The test of both at once, whoever comes
  first, stays as it was; a file never sent still answers 409.

The focus on the sign-in page (A-224 D):

- `apps/web/e2e/sign-in.spec.ts`, "the end of the session check takes the focus
  from nobody": the check is held by the test, so the order is the same every
  time. A language menu opened before it ends stays open and its choice counts;
  a link reached with the keyboard keeps the focus; with nothing touched, the
  e-mail field has it.

The base price (A-225):

- `packages/database/test/base-price.test.ts`: the default date, the CHECKs, RLS
  between tenants, the menu version. `packages/shared/src/base-price.test.ts`:
  when it is filled in.
- `apps/api/test/base-price.test.ts`: owner and platform may, the waiter may not,
  a non-member gets 404; `If-Match`; a new product and one from the catalogue; a
  price never changes an existing base price; a date in the future; a new
  reference date rewrites nothing; the guest menu and its `ETag`; nothing of it
  on an order; the audit entries.
- `apps/web/e2e/a225.spec.ts` (project `a212`, a venue of its own): the guest's
  menu and product in Croatian and English, light and dark, at 320 px (14 px or
  more, nothing cut, axe); nothing in the basket, on the order or while it is
  followed; the owner's warning, quick entry, dialog, reference date and log;
  the platform's form. Screenshots in `docs/design/screens/a225/` (not
  committed).
