# Security

What the API does to protect accounts, tenants and data, and where each rule is
enforced and tested. Scope: phases 1-2 (database, authentication, venues,
memberships). Guest sessions, ordering and realtime add their own sections when
they are built.

Nothing here is a claim of legal compliance. Legal and regulatory points are
listed as **EXTERNAL VALIDATION REQUIRED** in [DECISIONS.md](./DECISIONS.md).

## Layers

A request passes four global guards, in this order:

| #   | Guard            | Refuses                                                                                                 |
| --- | ---------------- | ------------------------------------------------------------------------------------------------------- |
| 1   | `OriginGuard`    | a state-changing request from another origin (CSRF)                                                     |
| 2   | `SessionGuard`   | nothing by itself: resolves the session cookie on every request and records why one was not accepted    |
| 3   | `RateLimitGuard` | a request over one of the route's limits                                                                |
| 4   | `PolicyGuard`    | everything that the route's policy does not allow, **including a route that has no policy** (403 + log) |

Below them the database enforces tenant isolation independently (Row Level
Security, composite foreign keys, a least-privilege runtime role): a bug in a
guard or a service cannot read or write another venue's rows. See
[DATABASE.md](./DATABASE.md).

## Policies (deny by default)

Every route carries exactly one of:

| Policy                  | Meaning                                                 |
| ----------------------- | ------------------------------------------------------- |
| `@Public()`             | no authentication                                       |
| `@Authenticated()`      | any signed-in staff user                                |
| `@PlatformAdminOnly()`  | signed-in platform administrator                        |
| `@RequirePermission(p)` | active member of `:venueId` whose role has permission p |

- A route without a policy answers 403 and logs an error; a test reflects every
  route from the router and fails if one has no policy.
- `@RequirePermission` requires `:venueId` in the path. A malformed id, an
  unknown venue and a venue the user is not an active member of all answer
  **404**, so venue ids cannot be probed. A member without the permission gets 403. A member of a venue that is not `ACTIVE` gets 403 (`venue_inactive`).
- The role comes from the **membership row**, looked up by the user id of the
  session. Nothing in the request body, query or headers can supply a role, a
  venue or a user.
- A platform administrator has no membership and therefore no access to venue
  routes.
- While a second factor is pending, every route answers 403 `MFA_REQUIRED`
  except the MFA endpoints, `GET /auth/me` (which then lists no memberships) and
  logout. This list is pinned by a test generated from the route table.

The permission matrix lives in one place, `packages/shared/src/permissions.ts`;
its inline snapshot test is the reviewed specification.

## Passwords

- Argon2id, m = 19 456 KiB, t = 2, p = 1 (OWASP minimum), stored as a PHC
  string. A CHECK constraint refuses anything that is not an Argon2id PHC string.
- Policy: 12-128 characters, at least 5 distinct characters, not equal to the
  e-mail address. Violations are returned as keys (`WEAK_PASSWORD`), never with
  the value.
- Hashes made with older parameters are upgraded on the next successful login.

### Login

- The answer is the same `INVALID_CREDENTIALS` for an unknown e-mail, a wrong
  password, a locked account, a disabled or deleted account and an account
  without credentials.
- Every attempt performs exactly one Argon2 verification (against a dummy hash
  when there is nothing to verify) and the same database statements, so the
  response time does not reveal whether an account exists.
- **Lockout**: 10 consecutive failures lock the account for 15 minutes. An
  attempt is counted _before_ the password is evaluated, in one atomic
  statement, so a burst of parallel guesses gets at most 10 evaluated. The lock
  lives in the database and works when Redis is down.
- A session is created only if the hash that was verified is still the stored
  one: a login cannot survive a concurrent password change or reset.

## Sessions

- Cookie `tf_session`: a 256-bit random opaque token (43 base64url characters).
  The database stores only its SHA-256. `HttpOnly`, `SameSite=Lax`, `Path=/`,
  `Secure` in staging and production, host-only unless `COOKIE_DOMAIN` is set.
  No JWT.
- Sliding idle timeout (default 12 h) and absolute lifetime (default 7 days);
  `last_seen_at` is written at most every 5 minutes.
- Checked on **every** request: revocation, both expiries, and that the user is
  still active and not deleted.
- Revoked by: logout, password change (every other session), password reset
  (every session), disabling or deleting the user.
- The MFA state of a session is recomputed from live data on every request, so a
  promotion to manager demands a second factor on the very next request.

## Second factor (TOTP)

- Mandatory for OWNER, MANAGER and platform administrators; the database
  computes `role_requires_mfa`. `MFA_ENFORCEMENT=false` is accepted only in
  development and test, and never switches off verification for a user who has
  a factor.
- RFC 6238, SHA-1, 6 digits, 30 s, window of one step either side.
- The secret is stored encrypted with AES-256-GCM (`MFA_ENCRYPTION_KEY`),
  bound to the user id as additional authenticated data: a ciphertext copied to
  another user does not decrypt. It is shown once, at enrolment.
- **Replay protection**: a code is accepted only if its time step is newer than
  the last accepted one (atomic `UPDATE`, plus a trigger that forbids moving the
  step backwards).
- Ten recovery codes (`XXXXX-XXXXX`, no ambiguous characters), stored as
  SHA-256, each usable once.
- **Lockout**: 5 consecutive failed verifications lock the factor for 15
  minutes (TOTP and recovery codes alike), counted before the code is evaluated
  and stored in the database.
- A confirmed factor cannot be replaced through the API. There is no
  self-service reset of a lost factor yet (DECISIONS.md Q-07).

## Rate limits

Fixed windows in Redis (one atomic script per hit). Subjects are hashed before
they become a Redis key; an e-mail subject is normalised (trimmed, lower case)
first, exactly like validation does.

| Route             | Limits (default)                            |
| ----------------- | ------------------------------------------- |
| login             | 30 / 15 min per IP, 15 / 15 min per e-mail  |
| MFA verify        | 5 / 5 min per session, 10 / 15 min per user |
| forgot password   | 10 / 15 min per IP, 3 / h per e-mail        |
| reset password    | 10 / 15 min per IP                          |
| accept invitation | 20 / 15 min per IP                          |
| change password   | 10 / 15 min per user                        |
| create invitation | 30 / h per user                             |

When Redis is unavailable these limits **fail open** and an error is logged;
the database lockouts above still hold. Anonymous guest endpoints (phase 3)
will fail closed.

The client address comes from the socket unless `TRUST_PROXY_HOPS` says how
many reverse proxies to trust; a wrong value lets clients forge
`X-Forwarded-For` (see [ENVIRONMENT.md](./ENVIRONMENT.md)). Raw IP addresses are
never stored: only an HMAC with `IP_HASH_SECRET`.

## CSRF and CORS

- `OriginGuard` on POST, PUT, PATCH and DELETE: if `Origin` is present it must
  equal `WEB_ORIGIN` exactly; if it is absent the request is refused when
  `Sec-Fetch-Site` says cross-site.
- Session cookies are `SameSite=Lax`.
- CORS allows exactly one origin, with credentials. The origin is compared for
  equality: never reflected, never a wildcard, never a pattern.
- Request bodies are JSON only (no form posts), at most 100 kB.

## Password reset and invitations

- Tokens are 256-bit random values; the database stores only their SHA-256.
  Links carry the token in the URL **fragment**, which is not sent to servers
  or in `Referer`.
- Reset: valid 60 minutes, single use (atomic consumption), only the newest
  link works. `POST /auth/password/forgot` always answers 202 with the same
  empty body and does its work after responding. The password policy is checked
  before the token is consumed. A reset revokes every session and does not sign
  in.
- Invitation: valid 7 days, one pending invitation per e-mail and venue. The
  role comes from the invitation, never from the request. An existing account
  must accept while signed in, with a matching e-mail. Of two simultaneous
  acceptances exactly one succeeds. Unknown, used, revoked and expired tokens
  all get the same answer.
- An invitation is revoked when its issuer loses the authority to issue it
  (removed, disabled, demoted).

## Memberships

- Nobody changes their own role or status, or removes themselves.
- OWNER manages everyone; MANAGER manages only WAITER and KITCHEN and can never
  change a role (no privilege escalation).
- The last active OWNER cannot be removed, demoted or disabled. Membership
  changes of a venue are serialised by a row lock, so two owners cannot remove
  each other at the same moment.
- The acting member's role is read again inside the transaction.

## Errors, logs and audit

- Every error has the envelope
  `{ "error": { "code", "message", "details", "request_id" } }`. No stack trace,
  no internal message, no submitted value. Validation errors list paths and
  message keys only.
- Request logs contain the method, the **route pattern** (not the URL), status,
  duration, user id and venue id. Headers, cookies, query strings and bodies
  are not logged; pino `redact` is a second line of defence for ad-hoc logging.
- Security events are written to the append-only `audit_logs` in the same
  transaction as the change they describe: `auth.login_succeeded`,
  `auth.login_failed`, `auth.logout`, `auth.password_changed`,
  `auth.password_change_failed`, `auth.password_reset_requested`,
  `auth.password_reset_completed`, `auth.mfa_enabled`, `auth.mfa_verified`,
  `auth.mfa_failed`, `auth.mfa_recovery_used`, `invitation.created`,
  `invitation.revoked`, `invitation.accepted`, `member.role_changed`,
  `member.disabled`, `member.enabled`, `member.removed`, `venue.created`,
  `venue.updated`, `venue.legal_updated`. Payloads hold no e-mail address, no
  token and no raw IP.

## Headers

`helmet` with a restrictive Content-Security-Policy (`default-src 'none'`, the
API serves no HTML), `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, and HSTS in staging and production (where HTTPS
is guaranteed); every response is `Cache-Control: no-store`.
The interactive API documentation relaxes the CSP for its own path only and is
not mounted in production.

## Secrets

- Configuration is validated at start-up and fails fast without ever printing
  a value ([ENVIRONMENT.md](./ENVIRONMENT.md)). Staging and production reject
  the documented development secrets and credentials.
- The running application has only the runtime database role. The owner role
  is used by migrations, seed and tests.
- CI scans the history with gitleaks and runs `pnpm audit --audit-level high`.

## Known gaps (tracked, not hidden)

| Gap                                                                                               | Where         |
| ------------------------------------------------------------------------------------------------- | ------------- |
| No production e-mail provider; `console` prints tokens to the log and is still allowed in staging | A-16, Q-06    |
| No procedure for a lost second factor                                                             | Q-07          |
| Failed logins of unknown e-mails grow the append-only audit table                                 | Q-08, Q-01    |
| Mail is sent from an in-process queue until the worker and outbox exist                           | A-48          |
| `cleanup_expired_auth()` is not scheduled yet                                                     | A-38          |
| No break-glass access for platform administrators (by design, later as an audited feature)        | spec 8.2      |
| No account-level notification e-mail on password change, new sign-in or MFA lock                  | not specified |
| Dependency and secret scanning, container scan, pen-test checklist, load and chaos tests          | phase 10      |
