# Security checklist (phase 10)

The review of the Lite product against the OWASP Top 10 (2021) and the parts of
OWASP ASVS 4.0 that apply to it. Every line says how the risk is handled and
**where the evidence is** (a test that fails if the protection goes away, or a
document). "External" means it cannot be decided or verified in code.

**EXTERNAL VALIDATION REQUIRED:** this is a self-review, not a penetration
test. An independent penetration test of the staging deployment is required
before the first venue goes live (phase 13); the "For the tester" section
lists what to aim at.

Status: ✅ in place and tested · 🟡 in place, partly verified · ⛔ open (tracked)

## A01 Broken access control

| Item                               | How                                                                                                                                            | Evidence                                                                                                                         | Status |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Deny by default                    | every route needs `@Public`, `@Authenticated`, `@PlatformAdminOnly` or one `@RequirePermission`; none = 403 and a start-up error               | `apps/api/test/rbac.test.ts` (route table snapshot, policy coverage)                                                             | ✅     |
| Tenant isolation in the API        | venue routes need an active membership; a non-member gets 404 (no probing)                                                                     | `rbac.test.ts`: every `:venueId` route with another venue's user → 404, no cookie → 401, role without permission → 403           | ✅     |
| Tenant isolation in the database   | Row Level Security on every tenant table, context only from the authenticated principal; composite foreign keys refuse cross-tenant references | `packages/database/test/rls.test.ts`, `integrity.test.ts` (as the real runtime role, which is not owner, superuser or BYPASSRLS) | ✅     |
| Privilege escalation between roles | `canManageRole`; only the platform manages staff (A-213); no self change; last owner protected                                                 | `packages/shared/src/permissions.test.ts`, `apps/api/test/members.test.ts`                                                       | ✅     |
| Guests                             | everything derived from the guest session; another session's order answers like a missing one                                                  | `apps/api/test/guest-orders.test.ts`, `guest-sessions.test.ts`                                                                   | ✅     |
| Platform administrators            | no implicit access to venue data                                                                                                               | `rbac.test.ts`, e2e `admin.spec.ts`                                                                                              | ✅     |
| Least privilege of database roles  | API role: no DELETE on orders/history/audit, no DDL; worker role: no table privilege at all, only `worker_*` functions                         | `rls.test.ts` (grant snapshot), `worker.test.ts`                                                                                 | ✅     |
| CORS                               | exactly one origin with credentials, never reflected                                                                                           | `apps/api/test/http.test.ts`                                                                                                     | ✅     |

## A02 Cryptographic failures

| Item                  | How                                                                                                        | Evidence                                                    | Status                                      |
| --------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------- |
| Passwords             | Argon2id m=19456 KiB, t=2, p=1                                                                             | `packages/shared/src/auth.test.ts`, `auth-login.test.ts`    | ✅                                          |
| Session and QR tokens | 256-bit random, only SHA-256 stored                                                                        | `guest-sessions.test.ts`, `auth-login.test.ts`              | ✅                                          |
| TOTP secrets          | AES-256-GCM, AAD = user id, key from the environment                                                       | `auth-mfa.test.ts`                                          | ✅                                          |
| IP addresses          | only an HMAC (IPv6 reduced to /64)                                                                         | `apps/api/test/unit/client-address.test.ts`                 | ✅                                          |
| TLS                   | HSTS when HTTPS; `Secure` cookies in staging/production; `upgrade-insecure-requests` in the CSP over HTTPS | `packages/config` env tests, `apps/web/src/lib/csp.test.ts` | 🟡 TLS termination is deployment (phase 12) |
| Key management        | keys only from the environment; staging/production refuse development values                               | `packages/config/src/env.test.ts`                           | 🟡 a secrets manager is phase 12            |

## A03 Injection

| Item                 | How                                                                                                                       | Evidence                                                                                     | Status |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------ |
| SQL                  | Prisma and tagged-template raw queries only (parameters); SECURITY DEFINER functions pin `search_path`                    | `rls.test.ts` (search_path of every definer function)                                        | ✅     |
| XSS                  | React escapes; no `dangerouslySetInnerHTML`; audit before/after shown as text; strict CSP with a nonce, no inline scripts | `apps/web/e2e/security.spec.ts` (header, nonce on every script, zero violations), lint rules | ✅     |
| Header/log injection | request ids validated; pino structured logs                                                                               | `http.test.ts`                                                                               | ✅     |
| Input validation     | every body/query/param through Zod (strict objects; control characters refused)                                           | `packages/validation` tests, `http.test.ts`                                                  | ✅     |

## A04 Insecure design

| Item                                   | How                                                                                       | Evidence                                                          | Status                |
| -------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------- |
| Prices never from the client           | server prices from the database; the client's total is only a consent check               | `guest-orders.test.ts` (PRICE_CHANGED)                            | ✅                    |
| Double orders                          | Idempotency-Key, same key + other payload refused                                         | `guest-orders.test.ts`, e2e `guest.spec.ts`                       | ✅                    |
| Order spam from a photographed QR code | rate limits fail closed; open-order caps per session and table; pausing a table; rotation | `guest-sessions.test.ts`, `guest-orders.test.ts`                  | ✅ (CAPTCHA: Q-10 ⛔) |
| State machine                          | in the application and in a database trigger, compare-and-swap versions                   | `packages/database/test/integrity.test.ts`, `concurrency.test.ts` | ✅                    |
| An order is never a receipt            | wording tests                                                                             | `apps/web/src/lib/messages.test.ts`                               | ✅                    |

## A05 Security misconfiguration

| Item                   | How                                                                                               | Evidence                               | Status |
| ---------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------- | ------ |
| Security headers (API) | CSP `default-src 'none'`, nosniff, DENY, no-referrer, CORP same-site, no-store, no `x-powered-by` | `http.test.ts`, e2e `security.spec.ts` | ✅     |
| Security headers (web) | strict CSP with a nonce, DENY, nosniff, no-referrer, COOP, Permissions-Policy                     | e2e `security.spec.ts`, `csp.test.ts`  | ✅     |
| Errors                 | standard envelope, no stack, no library or SQL names                                              | `http.test.ts`, e2e `security.spec.ts` | ✅     |
| OpenAPI UI             | not mounted in production                                                                         | `openapi.test.ts`                      | ✅     |
| Environment            | fail fast, values never printed; development settings refused in staging/production               | `packages/config/src/env.test.ts`      | ✅     |
| Slow clients           | HTTP timeouts                                                                                     | `http.test.ts`                         | ✅     |

## A06 Vulnerable and outdated components

| Item             | How                                                                                    | Evidence                                             | Status                   |
| ---------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------ |
| Dependencies     | `pnpm audit --audit-level high` in CI (clean at every level on 2026-10-18); Dependabot | `.github/workflows/ci.yml`, `.github/dependabot.yml` | ✅                       |
| CI supply chain  | actions pinned to commits; tools checksum-verified                                     | `.github/workflows/*.yml`                            | ✅                       |
| Container images | none yet                                                                               | —                                                    | ⛔ phase 12 (image scan) |

## A07 Identification and authentication failures

| Item                                    | How                                                                                                      | Evidence                                                            | Status              |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------- |
| Credential stuffing                     | rate limits per IP and e-mail; lockout after 10 failures; one Argon2 verification even for unknown users | `auth-login.test.ts`, `auth-rate-limit.test.ts`                     | ✅                  |
| MFA                                     | TOTP mandatory for owners, managers, platform admins; replay refused; recovery codes single use          | `auth-mfa.test.ts`, e2e `sign-in.spec.ts`, `admin.spec.ts`          | ✅                  |
| Sessions                                | opaque, HttpOnly, SameSite=Lax, idle + absolute expiry, revoked on logout and password change            | `auth-login.test.ts`, `auth-password.test.ts`                       | ✅                  |
| Cookie tossing from a sibling subdomain | the staff cookie has no `__Host-` prefix (name fixed by the specification)                               | —                                                                   | ⛔ Q-09 (decision)  |
| Lost second factor                      | no self-service reset                                                                                    | —                                                                   | ⛔ Q-07 (procedure) |
| E-mail tokens                           | single use, hashed, fragment only                                                                        | `auth-password.test.ts`, `invitations.test.ts`, e2e `admin.spec.ts` | ✅                  |

## A08 Software and data integrity failures

| Item                | How                                                                                                                         | Evidence                                                  | Status |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------ |
| CSRF                | Origin/Sec-Fetch-Site check on every state-changing request; SameSite cookies                                               | `rbac.test.ts` (Origin guard cases), `auth-login.test.ts` | ✅     |
| Uploads             | type sniffed from content, re-encoded (metadata stripped), size and pixel limits, no SVG; pre-signed upload without cookies | `media.test.ts`, `apps/web/src/lib/admin/admin.test.ts`   | ✅     |
| Append-only records | audit, order items, history                                                                                                 | `integrity.test.ts`                                       | ✅     |
| No lost events      | transactional outbox; chaos test                                                                                            | `apps/api/test/chaos.test.ts`                             | ✅     |

## A09 Security logging and monitoring failures

| Item                    | How                                                                                             | Evidence                                                  | Status                                               |
| ----------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------- |
| Security events audited | logins, MFA, password changes, member and role changes, price changes                           | `auth-*.test.ts`, `members.test.ts`, `menu-admin.test.ts` | ✅                                                   |
| No secrets in logs      | pino redaction of passwords, tokens, cookies, secrets                                           | `http.test.ts` (redaction), `auth-login.test.ts`          | ✅                                                   |
| Audit browsing          | owners and managers, never IP hash or user agent                                                | `reports.test.ts`                                         | ✅                                                   |
| Alerting                | metrics as structured log lines (outbox stalled, dead letters, escalations, analytics failures) | `apps/worker/test`                                        | 🟡 alert routing is phase 12/13                      |
| Audit retention         | append-only, no purge yet                                                                       | —                                                         | ⛔ Q-01, Q-08 (EXTERNAL VALIDATION REQUIRED: period) |

## A10 Server-side request forgery

| Item              | How                                                                             | Evidence    | Status |
| ----------------- | ------------------------------------------------------------------------------- | ----------- | ------ |
| Outbound requests | the API fetches no user-supplied URL; storage endpoints come from configuration | code review | ✅     |

## Availability (not in the Top 10, in scope)

| Item                          | How                                                                                                                                             | Evidence                                         | Status                                        |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------- |
| Load: a busy café             | k6 load test, 0 errors, nothing lost                                                                                                            | `pnpm load`, A-154                               | ✅ (production sizing: phase 12)              |
| Redis outage                  | staff keep working (PostgreSQL); guests are refused while their limiter is down (fail closed, A-58); events wait in the outbox and arrive after | `chaos.test.ts` (production rate limiter), A-153 | ✅                                            |
| PostgreSQL outage             | `/ready` 503 without detail                                                                                                                     | `health.test.ts`                                 | 🟡 failover is the managed service (phase 12) |
| Shared Wi-Fi of a large venue | per-address guest limits are configurable                                                                                                       | `RATE_LIMIT_OVERRIDES`                           | 🟡 tune per venue size (see A-154)            |

## For the tester (scope of the external penetration test)

1. Tenant isolation: with two venues and every role, try every `/venues/:id/…`
   route across venues, guessed ids, and RLS bypass through filters.
2. Guest abuse: a photographed QR code from outside, many sessions, order
   floods, replayed idempotency keys, price manipulation.
3. Authentication: login brute force behind a proxy (`TRUST_PROXY_HOPS`), MFA
   replay and race, session fixation, password reset and invitation tokens.
4. XSS through every tenant text (menu names, notes, cancel reasons, audit
   before/after) on guest, board and admin pages; CSP bypasses.
5. Uploads: polyglot files, decompression bombs, oversized images.
6. Realtime: joining another venue's room, a socket after revocation.
7. Infrastructure (phase 12): TLS, headers at the load balancer, the storage
   bucket policy, exposed ports.
