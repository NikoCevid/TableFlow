# Security

What the API does to protect accounts, tenants and data, and where each rule is
enforced and tested. Scope: phases 1-3 (database, authentication, venues,
memberships, tables, QR codes, guest sessions). Ordering and realtime add their
own sections when they are built.

Nothing here is a claim of legal compliance. Legal and regulatory points are
listed as **EXTERNAL VALIDATION REQUIRED** in [DECISIONS.md](./DECISIONS.md).

## Layers

A request passes four global guards, in this order:

| #   | Guard            | Refuses                                                                                                                         |
| --- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `OriginGuard`    | a state-changing request from another origin (CSRF)                                                                             |
| 2   | `SessionGuard`   | nothing by itself: resolves the staff cookie (and, on guest routes only, the guest cookie) and records why one was not accepted |
| 3   | `RateLimitGuard` | a request over one of the route's limits (rules in order, stopping at the first refusal)                                        |
| 4   | `PolicyGuard`    | everything that the route's policy does not allow, **including a route that has no policy** (403 + log)                         |

Below them the database enforces tenant isolation independently (Row Level
Security, composite foreign keys, a least-privilege runtime role): a bug in a
guard or a service cannot read or write another venue's rows. See
[DATABASE.md](./DATABASE.md).

## Policies (deny by default)

Every route carries exactly one of:

| Policy                  | Meaning                                                         |
| ----------------------- | --------------------------------------------------------------- |
| `@Public()`             | no authentication                                               |
| `@Authenticated()`      | any signed-in staff user                                        |
| `@PlatformAdminOnly()`  | signed-in platform administrator                                |
| `@RequirePermission(p)` | active member of `:venueId` one of whose roles has permission p |

- A route without a policy answers 403 and logs an error; a test reflects every
  route from the router and fails if one has no policy.
- `@RequirePermission` requires `:venueId` in the path. A malformed id, an
  unknown venue and a venue the user is not an active member of all answer
  **404**, so venue ids cannot be probed. A member without the permission gets 403. A member of a venue that is not `ACTIVE` gets 403 (`venue_inactive`).
- The roles come from the **membership row**, looked up by the user id of
  the session; a membership may hold several (A-213 B16) and may do what any
  of them may, never more (the union, property-tested). Nothing in the request body, query or headers can supply a role, a
  venue or a user.
- A platform administrator has no membership. Two exceptions let them set a
  venue up, audited as PLATFORM in the venue's own log: its floor plans and
  tables under `/platform/venues/:venueId/floor-plans...` (A-183), and, on the
  venue's own routes, only the permissions of `PLATFORM_SETUP_PERMISSIONS`
  (A-188): venue data and settings, staff, tables and QR codes, the menu. Never
  orders, guests, guest sessions, events, analytics or the audit log: those
  routes answer the platform 404 like an outsider, and the realtime staff room is
  for members only. The platform is never a member (no membership row, no member
  id). RLS does not narrow it further: the API and the module boundary do, each
  held by a test generated from the route table. In a venue's audit log the
  platform's changes show as "Platforma (name)": `audit_platform_actors()` gives
  the names of PLATFORM actors of the current venue only.
- **A platform administrator is never a member of a venue** (A-195), in two
  layers. The application: accepting an invitation as a signed-in platform
  administrator is refused as `INVITATION_INVALID`, the invitation stays
  unused, and the attempt is audited as
  `invitation.accept_rejected_platform_admin` with no venue (so the venue's
  staff cannot read it) and no personal data; an invitation to such an address is created as any other, so inviting reveals
  nobody's role; "Dodaj kafić" refuses a platform administrator's address as
  the first owner at once (`platform_admin_email` at `ownerEmail`); accepting
  as a new account with that address is 409 `USER_EXISTS`. The database
  (migration `20261117120000_platform_admin_not_member`, SQLSTATE TF017): a
  `venue_members` row that is not soft-deleted, whatever its status, is
  refused for a platform administrator, for every role; turning the flag on is
  refused while the user has such a row; the two triggers lock the user's row
  so neither can slip past the other. The migration refuses to run while such
  memberships exist (it says how many, changes nothing).
- **The platform's product catalogue** (A-194) belongs to no venue and is the
  platform's alone, in two layers: its routes (`/platform/catalog`, and the
  import under `/platform/venues/:venueId/menu`) are for platform
  administrators behind their second factor; its three tables have RLS with
  one policy, `platform_only`, on `tf_is_platform_admin()` (false without a
  user in the context), so an owner's or waiter's transaction reads no row
  and writes none, and no role may DELETE. Nothing in it refers to a venue;
  a product refers to its catalogue origin (`catalog_item_id`, set once,
  never changed), never the other way, and no route counts a catalogue item
  across venues. An import writes only through the venue's own RLS in the
  venue's context, copies pictures as new files of the venue, and is audited
  in the venue as PLATFORM; catalogue changes are audited with no venue.
  Brands' pictures and logos: EXTERNAL VALIDATION REQUIRED.
- The platform never sees nor sets a password (A-189). It adds staff with
  invitations (the link shown once, only its hash stored; nobody joins
  without accepting) and gives a member a new login link through
  `platform_issue_login_link()`: never for a platform administrator or someone
  of another venue, older links retired, every session ended, rate limited and
  audited without the token. A link is a bearer credential while it lives; a
  second factor stays required for accounts that have one.
- **Lifetime of these links: 7 days** (A-212; it was 24 hours), the same as a
  staff invitation: the owner's link from the wizard, the platform's
  invitations in "Osoblje i prijave" and "Nova prijava". Still **single use**,
  only the SHA-256 of the token in the database, the token only in the URL
  fragment (`#token=`, never sent to a server, removed from the address bar on
  arrival), never in the audit log or the logs. The database caps a login link
  at 7 days (`platform_issue_login_link()`, migration
  `20261205120000_login_link_seven_days`). **Why it is acceptable:** the
  link is shown once to the platform administrator, sitting with the owner,
  and mailed only on request; the longer window is a longer exposure only for a
  link that leaked before use, and that is closed with **"Pošalji novi link"**:
  `POST /venues/:venueId/invitations/:invitationId/reissue` (`member.invite`,
  the same role rules and rate limit as inviting) revokes the pending
  invitation and issues a new one in one transaction, audited as
  `invitation.reissued` (the old invitation's id, the role, the expiry; never
  the token or the address). For a member, "Nova prijava" already retires
  every older link. An accepted or revoked invitation is never revived (409
  `invitation_not_pending`).
- Copying a menu between venues (A-190) is a platform route only: no member of
  either venue can read the other's menu. The copy holds nothing of the source:
  new ids, images as new files under the target's prefix.
- The whole onboarding is held end to end by
  `apps/web/e2e/onboarding-journey.spec.ts`: through a new venue's first accepted
  order the platform's requests for its orders and events answer 404, and its
  workspace shows none of them.
- While a second factor is pending, every route answers 403 `MFA_REQUIRED`
  except the MFA endpoints, `GET /auth/me` (which then lists no memberships) and
  logout. This list is pinned by a test generated from the route table.

The permission matrix lives in one place, `packages/shared/src/permissions.ts`;
its inline snapshot test is the reviewed specification.

- The location check (A-213 B15): the guest's position is a request body
  used once, in memory, to compute a distance; only the outcome is stored.
  The route is a guest's, rate-limited per session and per address, failing
  closed. A guest can send only a position or a reason (never claim to be
  inside); a refused body is answered with field names, never values. The
  venue's own setting is the platform's only. Staff let a table through by
  `POST .../tables/:tableId/location-pass` (`table.ordering`, audited, the
  count only). It raises the bar against ordering from outside, it is not
  proof: a browser can be told any position.
- `table.ordering` (A-212 B): the owner and the waiter may pause
  and resume QR ordering on one table through its own route
  (`PUT /venues/:venueId/tables/:tableId/ordering`, If-Match, body
  `{ orderingEnabled }` and nothing else). Every other change to a table stays
  `table.write`. The kitchen may not; the platform may not either, because the
  permission is operational, not setup. The role is read again inside the
  transaction, and every change is audited (`table.ordering_changed`).
- A table made in "Stolovi i QR" is placed on the published floor plan by the
  server inside the same transaction, audited as SYSTEM with `caused_by` the
  member who made the table (`floor_plan.table_placed`). The plan's
  version changes, so an editor open at the same time gets a 409 and reloads
  instead of overwriting the new table.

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

- Cookie `__Host-tf_session` over HTTPS (`tf_session` in local development,
  or when `COOKIE_DOMAIN` is set; A-161): a 256-bit random opaque token (43
  base64url characters). The database stores only its SHA-256. `HttpOnly`,
  `SameSite=Lax`, `Path=/`, `Secure` in staging and production, host-only
  unless `COOKIE_DOMAIN` is set. Only the deployment's one name is read. No JWT.
- Sliding idle timeout (default 12 h) and absolute lifetime (default 7 days);
  `last_seen_at` is written at most every 5 minutes.
- Checked on **every** request: revocation, both expiries, and that the user is
  still active and not deleted.
- Revoked by: logout, password change (every other session), password reset
  (every session), disabling or deleting the user.
- The MFA state of a session is recomputed from live data on every request, so
  making someone a platform administrator demands a second factor on the very
  next request.

### Platform administrators (A-214)

A platform administrator can open and set up every venue, so their session is
stricter; waiters and owners keep the rules above.

- **A browser-session cookie**: the cookie has no `Expires`/`Max-Age`, so the
  browser drops it when it is closed (fully: every window of that browser).
- **30 minutes idle**: a request after 30 minutes without one is refused
  (401) and the administrator signs in again (with the second factor).
  `last_seen_at` is written at most once a minute for these sessions, so the
  idle limit is exact to the minute.
- **8 hours absolute**, however active the session.
- Both limits are judged by the server on every request from
  `users.is_platform_admin` (live), against the earlier of the stored expiry
  and `created_at`/`last_seen_at` plus the limit: a member made a platform
  administrator mid-session gets the stricter limits at once.
- The constants live in `@tableflow/shared` (`PLATFORM_SESSION_IDLE_MINUTES`,
  `PLATFORM_SESSION_ABSOLUTE_HOURS`, `PLATFORM_SESSION_TOUCH_INTERVAL_SECONDS`);
  tests: `apps/api/test/platform-session.test.ts`, e2e `a214.spec.ts` (6).

**Why the same browser opens without signing in, but a private window asks.**
The session lives in a cookie of that browser profile. While the browser is
open and the session is valid (used within 30 minutes, under 8 hours old), every
tab and every new window of the same profile sends the same cookie, so the
platform opens without a sign-in. A private (incognito) window is a separate,
empty cookie store: it has no session cookie, so it asks for the sign-in, and
closing it throws its cookies away. Closing the whole normal browser drops the
platform cookie too (it has no expiry); a browser set to "continue where you
left off" may restore session cookies, which is why the server-side 30-minute
and 8-hour limits hold whatever the browser keeps.

## Second factor (TOTP)

- **Mandatory only for platform administrators** (A-192, replacing
  specification 7.4, which required it of OWNER and MANAGER too); the database
  computes `role_requires_mfa` (now the platform flag alone). Owners and
  waiters sign in with e-mail and password; nothing asks them
  to enrol, at first sign-in or after an invitation.
- **Optional for everyone else**, in "Moj račun": turned on with the usual
  enrolment; once on, every sign-in asks for the code, exactly as for a
  required factor. Turned off with `POST /auth/mfa/disable { password, code }`:
  the password is counted like a sign-in, the code goes through the same
  lockout and replay protection (a recovery code does not turn it off), then
  the factor and its recovery codes are deleted by `auth_disable_mfa()`, the
  one function allowed to (the runtime role never deletes from the auth
  tables), for the transaction's own user only and never for a platform
  administrator (TF015, 409 `mfa_required_for_account`); every other session
  of the person ends; audited `auth.mfa_disabled`.
- `MFA_ENFORCEMENT=false` is accepted only in development and test (it now
  means "not even the platform administrator"); in staging and production it
  must stay true. It never switches off verification for a user who has a
  factor.
- **Accepted risk** (A-192, approved by the product owner 2026-11-24): an
  owner's account is protected by the password alone unless they turn the
  factor on; the owner sees the venue's reports, staff and orders and changes
  prices (A-213; setting up is the platform's, behind its required factor). **To be decided again before more than 3
  venues use TableFlow.** Controls:
  - the password policy, the per-account and per-IP lockouts, sessions ended
    on a password change, the audit log;
  - (A-204) a constant, quiet reminder on every administration page,
    "Zaštitite račun drugim faktorom", with a link to "Moj račun"; it blocks
    nothing;
  - (A-204) an e-mail to the owner on a sign-in from a new device,
    a changed password (in "Moj račun" or by a reset link), and a second
    factor turned on or off. A device is new when no session of the person
    within 30 days had the same kind of device and browser AND the same IP
    HMAC; the raw IP is never stored. The mail says what happened, when
    (Croatian time) and the general kind of device ("računalo, Chrome"),
    never an IP address, a token or the user agent, and links "Nisam to bio
    ja" to `/forgot-password` (a new password ends every session). It is
    written in the transaction of the event (`security_notifications`, a
    transactional outbox without address, IP or user agent) and sent by the
    API after the commit; a sweep every minute retries what is left (5-minute
    lease, at most 5 attempts, given up after a day). Safe with several API
    instances: a row is claimed with `FOR UPDATE SKIP LOCKED`, one per send,
    so no two instances send the same mail (tested with two at once); a
    rolled-back event leaves no row and so no mail. Rows are removed 30 days
    after the event by the worker's cleanup. The mail provider is Q-17's (in tests the in-memory provider).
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
- A confirmed factor cannot be replaced through the API (it can be turned off
  and on again, with the password and a current code). There is no
  self-service reset of a lost factor yet (DECISIONS.md Q-07); for an owner or
  a waiter the platform's "Nova prijava" sets a new password, not a new
  factor.

## Rate limits

Fixed windows in Redis (one atomic script per hit). Subjects are hashed before
they become a Redis key; an e-mail subject is normalised (trimmed, lower case)
first, exactly like validation does.

The rules of a route are evaluated **in the order shown and stop at the first
refusal**, so a request that is refused by a narrow rule does not count against
a wider, shared one. Someone who has used up their own budget cannot keep
spending the budget of a table, of a café's shared network address or of
somebody else's e-mail address.

| Route                                                                     | Limits (default)                                                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| login                                                                     | 30 / 15 min per IP, 15 / 15 min per e-mail                                                 |
| MFA verify                                                                | 5 / 5 min per session, 10 / 15 min per user                                                |
| forgot password                                                           | 10 / 15 min per IP, 3 / h per e-mail                                                       |
| reset password                                                            | 10 / 15 min per IP                                                                         |
| accept invitation                                                         | 20 / 15 min per IP                                                                         |
| change password                                                           | 10 / 15 min per user                                                                       |
| create invitation                                                         | 30 / h per user                                                                            |
| create table, rotate QR                                                   | 120 / h per user (rendering an image costs CPU)                                            |
| **guest:** scan (`POST /guest/sessions`)                                  | 10 / 5 min per address at one code, then 300 / 5 min per address, then 60 / 5 min per code |
| change the menu (every write)                                             | 600 / 10 min per user                                                                      |
| upload an image (announce, send, complete, delete)                        | 300 / 10 min per user                                                                      |
| **guest:** read (`GET /guest/session`, `GET /guest/menu`)                 | 120 / min per guest session, then 1200 / min per address                                   |
| **guest:** images (`GET /guest/media/:id`)                                | 600 / min per guest session, then 6000 / min per address                                   |
| **guest:** place an order                                                 | 10 / 10 min per guest session, then 600 / 10 min per address                               |
| move or acknowledge an order                                              | 1200 / 10 min per user                                                                     |
| every other staff change (venue, tables, QR revoke, members, invitations) | 300 / 10 min per user                                                                      |
| analytics, audit log                                                      | 120 / 10 min per user                                                                      |
| open a venue (platform)                                                   | 30 / h per user                                                                            |
| realtime connection                                                       | 600 / min per address                                                                      |
| an error report of a browser (`POST /client-errors`)                      | 30 / 5 min per address; refused when Redis is down                                         |

Every route that changes something has a limit; a test fails when a new one
does not (the only reviewed exceptions: logout, and starting an MFA
enrolment).

Rule names (for `RATE_LIMIT_OVERRIDES`, see [ENVIRONMENT.md](./ENVIRONMENT.md)):
`loginPerIp`, `loginPerEmail`, `mfaVerifyPerSession`, `mfaVerifyPerUser`,
`forgotPasswordPerIp`, `forgotPasswordPerEmail`, `resetPasswordPerIp`,
`acceptInvitationPerIp`, `changePasswordPerUser`, `invitePerUser`,
`qrGeneratePerUser`, `qrExportPerUser`, `menuWritePerUser`, `mediaWritePerUser`,
`guestSessionCreatePerCodeAndIp`, `guestSessionCreatePerIp`,
`guestSessionCreatePerCode`, `clientErrorPerIp`, `guestReadPerSession`, `guestReadPerIp`,
`guestMediaPerSession`, `guestMediaPerIp`, `guestOrderCreatePerSession`,
`guestOrderCreatePerIp`, `orderWritePerUser`, `staffWritePerUser`,
`reportReadPerUser`, `platformWritePerUser`, `floorPlanWritePerUser`,
`realtimeConnectPerIp`.

When Redis is unavailable (or does not answer within a second):

- staff rules **fail open** and an error is logged; the database lockouts
  above still hold;
- **guest rules fail closed**: an anonymous endpoint without a working limiter
  is not served (429). A reviewed route table in the tests marks every rule
  that fails closed.

The client address comes from the socket unless `TRUST_PROXY_HOPS` says how
many reverse proxies to trust; a wrong value lets clients forge
`X-Forwarded-For` (see [ENVIRONMENT.md](./ENVIRONMENT.md)). Raw IP addresses are
never stored: only an HMAC with `IP_HASH_SECRET`. An IPv6 address is reduced to
its /64 first (a subscriber can otherwise pick a new address for every
request); per-address limits for guests are generous because all guests on a
venue's Wi-Fi share one address.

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

## QR codes

- A code encodes `<web origin>/t/<token>` and nothing else. The token is 256
  random bits; the database stores its SHA-256 and an 8-character prefix for
  display. The token is returned once (when the code is created or rotated)
  and is afterwards only inside the image.
- The image is a PNG kept in **private** storage and served only to staff with
  `qr.manage`, as a download. Storage keys are built by the server and still
  validated at the storage port (no path traversal through a bug upstream).
- **Rotation** makes the printed code invalid at once, or after an optional
  grace period of at most 24 hours (also a CHECK constraint). "Rotate now" also
  ends older codes that were still inside a grace period. **Revocation** ends
  every working code without issuing a new one.
- A code only moves forward (ACTIVE, ROTATED, REVOKED); its token and table
  never change; a grace period can be shortened but not extended (triggers).
- Rotating and revoking need `If-Match` naming the code the editor is looking
  at, so a double click or two managers cannot rotate away a code that was
  issued a moment ago.
- Audit rows hold prefixes only: no token, no hash, no storage key.

## Guests

- A guest is anonymous. Scanning a code (`POST /guest/sessions`) creates a
  session bound to **one table and the code it was scanned from**. The cookie
  (`tf_guest`; `__Host-tf_guest` over HTTPS without a cookie domain, so a
  sibling subdomain cannot plant one) is HttpOnly, SameSite=Lax, a different
  cookie from the staff one, and holds a 256-bit token stored only as SHA-256.
- A guest never sends a venue, table or session id: everything comes from the
  session. Guest responses contain no ids.
- **One answer** (`QR_INVALID`, 404) for a token that never existed, a rotated
  or revoked code, an inactive or deleted table and a venue that is not
  active. The holder of a _valid_ code of a table with ordering paused is told
  so (`ORDERING_PAUSED`).
- A session lives for the venue's `guest_session_ttl_minutes` (180 by default,
  in the venue's settings) and cannot be extended (trigger): not by activity,
  not by an order in play. The guest is told why (`details.reason:
"lifetime"`, A-212). On every request it is re-checked from live data: it ends
  with its code (rotation without grace, revocation, end of grace), with its
  table (deactivated, deleted) and with its venue (not ACTIVE).
- **Idle limit** (A-212 D): a session also ends after the venue's
  `guest_session_idle_minutes` (default 30, 10–180) without a request from
  the guest's own app. The server's periodic re-check of an open realtime
  connection does not count, so a connection left open does not keep a
  session alive. A session with an order the venue is still dealing with is
  not idle: its guest is following it. The 401 says why
  (`details.reason: "idle"`), so the guest reads "scan the code again". The
  limit is measured from `last_seen_at`, written at most once a minute.
- **"Nema nikoga za stolom"** (A-212 D): staff reject an order with the reason
  code `NOBODY_AT_TABLE` and the session that sent it ends at once (audited
  as `guest_session.ended`). Only that session: other guests at the table keep
  theirs. Its guest is told why (`details.reason: "nobody_at_table"`) and must
  scan the code on the table again. **Nobody is blocked by address**: guests
  on the venue's Wi-Fi share one, and the same phone may scan again. Repeated
  abuse is handled with "Zamijeni QR kod" (the photographed code stops) and by
  pausing ordering on the table (docs/PILOT.md, "Narudžba za prazan stol").
  Rate limits are unchanged and stay fail closed.
- **"Dovršeno"** (A-212 C): delivering a table's orders ends every active
  guest session of that table (audited as `guest_session.ended`, reason
  `table_finished`), except one whose order still waits to be accepted (its
  guest must still be able to follow it). The next guests at the table scan
  again; a guest gone does not leave a session that orders onto the next
  guests' bill. Who may do it: `order.transition` (owner, waiter),
  with an Idempotency-Key, limit `orderWritePerUser`.
- The scanned code is checked again inside the transaction, under the table's
  row lock: a scan that loses a race with a rotation creates nothing.
- Staff and guests never cross: the guest cookie is read only on guest routes
  and opens no staff route; a staff session opens no guest route.

### Spam (a printed code can be photographed)

| Protection                                                                                                                                                                                                                                                                                  | Where                                     | Holds without Redis |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | :-----------------: |
| Rate limits per address-at-a-code, per address, per code, per session; **fail closed**                                                                                                                                                                                                      | `RateLimitGuard`                          | refuses everything  |
| At most 12 live sessions per address at one code and 60 per code (`GUEST_SESSIONS_PER_CODE_*_MAX`). A new guest is not turned away: the **stalest idle** session makes room. A session with an unfinished order is never ended this way; only if nothing can make room is the scan refused. | database, under the table lock            |         yes         |
| Staff can pause ordering on one table or the venue; the platform deactivates a table or rotates / revokes its code                                                                                                                                                                          | staff API                                 |         yes         |
| Limits on open orders per session and per table                                                                                                                                                                                                                                             | database, under the table lock            |         yes         |
| CAPTCHA on suspicious behaviour                                                                                                                                                                                                                                                             | not built (optional in the specification) |                     |

Why sessions are replaced instead of refused: a cap that refuses would let one
phone with a photo of the code lock a table for the whole session lifetime, and
a busy table would lock itself.

## Orders

- **The server prices every order** from the live menu inside the order
  transaction; the client sends ids, quantities and modifier ids only. A price
  in the body is refused (strict schema). `expectedTotal` is only the guest's
  consent: a different server total is a 409 with the new amounts.
- A guest acts only on its own session's orders; every id comes from the
  session. Any other order id is 404, the same as one that does not exist.
- The guest view carries no table, session or staff ids and never the staff's
  cancellation text: only `cancelReasonCode`, a closed code the client
  translates (A-201). The realtime payload carries neither.
- Text written by guests and venues (notes, names, descriptions, tables,
  catalogue, floor plans, the venue profile) refuses control characters and
  bidi or zero-width formatting characters (`invisible_characters`, A-201);
  everything is rendered as text, never as HTML.
- **Notes are erasable, never editable** (A-201 part 4). A note can name an
  allergy (health data, GDPR Art. 9). The order's `guest_note` and each
  line's note (`order_item_notes`, a tenant table of its own because
  `order_items` is append-only) can only go to NULL, once, with a reason
  code (`RETENTION` | `GUEST_REQUEST`, CHECK, no free text). Triggers refuse
  every other change, a second redaction and DELETE (TF002), as the owner
  too. The runtime role holds UPDATE on `orders` only for `status`,
  `version`, `cancel_reason`, `cancel_reason_code`, `acknowledged_at`,
  `acknowledged_by_user_id` and `updated_at`, and SELECT/INSERT on
  `order_item_notes`: it cannot even name a note in an UPDATE (42501).
  Redaction happens only in SECURITY DEFINER functions:
  `redact_order_notes()` (runtime role, current venue, behind
  `order.notes.redact`: OWNER, never the platform) and
  `worker_redact_order_notes()` (worker role, after
  `ORDER_NOTE_RETENTION_DAYS`, default 30). Both also strip the notes from
  the stored answer of the order's idempotency key. Note text never reaches
  the outbox, the audit log (counts only), analytics or the logs (pino
  redacts `guestNote` and every `note`); a test proves that a unique text is
  nowhere after a redaction.
- **The idempotency hash says nothing without a key** (A-203).
  `idempotency_keys.request_hash` is HMAC-SHA256 of the canonical request with
  `IDEMPOTENCY_HASH_SECRET` (at least 32 bytes, required in staging and
  production, never the same as `IP_HASH_SECRET`, never logged). The request
  holds the notes, so a plain SHA-256 would let anyone who reads the
  database guess a redacted note by hashing likely ones. A redaction keeps
  the hash (a retry still replays) and rewrites only the stored answer. Rows
  stored before A-203 (plain SHA-256) are still matched until they expire,
  24 hours after the deploy, so no active key can place an order twice.
- **Backups keep notes.** A redacted note stays in the database backups and
  the WAL archive (PITR) until they expire under their own retention. It is
  not restored into the live database by anything but a full restore, after
  which the retention job removes it again within the hour. **EXTERNAL
  VALIDATION REQUIRED** (Q-19, A-201): the note retention period, its lawful
  basis, and whether backups need a shorter retention or a documented
  exception.
- Staff transitions re-check the role inside the transaction (a demotion a
  moment ago counts), go through the state machine and the role rules of
  `packages/shared`, and are a compare-and-swap on `version` (the database
  trigger enforces the same machine and the version step). Cancelling a
  started order needs OWNER and a reason; it is audited.
- `Idempotency-Key` is required: a double click or a retry cannot create two
  orders. Keys are scoped to the guest session.
- Spam: open-order caps per session and per table under the table lock
  (A-98), fail-closed rate limits on placing orders, ordering pause per table.
- Busy database (deadlock, lock timeout): 409 `busy_try_again`, never a 500
  and never a partial order.

## Realtime

- The handshake is authenticated like a request: the session cookie (staff)
  or the guest cookie, checked against live data (session, second factor,
  user, membership, venue, `order.read`). A non-member gets `NOT_FOUND`.
- Cross-site WebSocket hijacking: the handshake is refused before any
  Socket.IO work unless `Origin` is `WEB_ORIGIN` (or, without `Origin`,
  unless the browser says it is same-site).
- The server alone decides the rooms (`venue:<id>:staff`, the guest's own
  session); clients cannot join rooms or send anything (ignored, 1 KB cap).
- Events carry no data (`{type, id, version, seq}`); every read happens over
  REST and is authorised again.
- Open sockets are re-checked every 30 s; logout, password change and reset,
  membership changes and table/QR changes end them at once. A socket that
  completes its handshake at the moment of a revocation can live until the
  next re-check (at most 30 s), and it carries no data.
- The re-check does not extend an idle session; an open board's REST polling
  does (A-118), up to the absolute limit.

## Guest web app

- The QR token is in the address bar only until the page script runs; it is
  sent once, in a request body, and never stored (A-122). Proxies must not
  log `/t/*` paths.
- A guest never sends a price: ids, quantities, choices, a note and the
  total they agreed to (a consent check). The server prices again.
- Idempotency keys protect against double taps, retries and lost answers;
  an unknown outcome is resolved before any other order (A-126).
- Basket and pending order are in the tab's sessionStorage (no personal
  data); stored values are parsed defensively and validated by the server.
- Menu texts and notes are rendered as text; no `dangerouslySetInnerHTML`.
- Every page says that the guest pays the waiter and that an order is not a
  receipt.

## Worker

- Its own role (`tableflow_worker`) with no privilege on any table: it can
  only call the reviewed `worker_*` functions, which take no time from the
  caller (A-106, A-107). Tests pin its privileges.
- Logs carry ids and counts only; connection strings are redacted.

## Web app

- No session or token ever reaches JavaScript: the API's cookie is
  `HttpOnly`; the web server is not involved in authentication.
- `?next=` after sign-in is only ever a path of this site (no other origin,
  no `//`, no backslashes, no control characters; property-tested).
- Tenant texts (names, notes, reasons) are rendered as text by React; there
  is no `dangerouslySetInnerHTML` anywhere.
- Headers: see A-119 (CSP, `frame-ancestors 'none'`, HSTS on https,
  `no-referrer`, Permissions-Policy: camera, microphone, payment, usb off;
  geolocation for this origin only, A-213 B15). Pages are `noindex`.
- The second-factor QR code is drawn in the browser from the enrolment
  answer; the secret is sent nowhere else.
- Signing out only counts when the server confirms it (A-117).
- Administration (A-131 to A-140): permissions only hide controls; every
  change sends `If-Match` and a conflict is explained, never merged;
  destructive actions (delete, deactivate, hide, disable, remove, revoke,
  replace a QR code, cancel an order) ask first. Image bytes go to a
  pre-signed URL without cookies or referrer. E-mail tokens stay in the URL
  fragment (never sent to a server by the browser) and are removed from the
  address bar at once.

## Menu

- Reading needs `menu.read`, changing needs `menu.write`; both are re-checked
  inside the transaction that makes the change (a member demoted a moment ago
  does not get one last change through).
- Every change runs under the exclusive lock of the venue row, needs `If-Match`
  and writes its audit entry in the same transaction. A price change of a
  product or a modifier is its own audit entry with the old and the new price.
- Prices are integers in minor units from the request body to the database
  column; a decimal or a text price is refused at validation.
- A body can only refer to things of its own venue: ids are looked up with the
  venue of the principal, and the database's composite foreign keys refuse a
  cross-venue reference even if the application did not.
- **Names and descriptions are text written by the venue and shown to guests.**
  The API stores them as written and returns them only inside JSON
  (`nosniff`, no HTML is ever served). The web app must encode them when it
  displays them; `dangerouslySetInnerHTML` is forbidden for them.
- The guest menu contains only what is on offer and no internal field
  (no version, position, flag, timestamp or tenant id). Hidden things are
  absent rather than flagged.

## Images

An uploaded file is hostile until proven otherwise.

| Threat                                                           | Defence                                                                                                                                                                                             |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A script or document disguised as an image (SVG, HTML, polyglot) | Nothing uploaded is ever served. Only the re-encoded WebP is, as `image/webp` with `nosniff` and a `sandbox` CSP. Bytes appended to an image do not survive re-encoding.                            |
| A file that attacks the decoder                                  | Signature gate (JPEG, PNG, WebP by their first bytes) before any decoder; every other loader of the library is switched off; damaged files are refused, not repaired; dependency audit in CI.       |
| Decompression bomb                                               | 10 MiB upload limit; 40 million pixel limit enforced by the decoder before it allocates; first frame only.                                                                                          |
| Memory exhaustion by many uploads                                | Two images inspected at once per process, eight waiting, the rest refused (429); reading the upload is inside that bound; one completion per image at a time; rate limit per user.                  |
| Private data inside a photo (GPS position, camera, owner)        | The stored image is made from pixels only: EXIF, ICC, XMP and comments are gone.                                                                                                                    |
| Reading another venue's image or QR code through a forged row    | Storage keys are derived from the principal's venue and the id, never read from a row; the database enforces the same derivation.                                                                   |
| Swapping a picture after it was approved                         | A READY image is immutable in the database and its file is written exactly once, under the row lock.                                                                                                |
| A guest collecting images that are not on the menu               | A guest gets only images that a visible product of their own venue shows.                                                                                                                           |
| A shared cache serving one venue's picture to another            | `Cache-Control: private` and `Vary: Cookie`.                                                                                                                                                        |
| The API buffering uploads it will refuse                         | With object storage the bytes never reach the API. Otherwise the body is read only after authentication, origin check, rate limit, permission, and a check of the headers against the announcement. |
| Storage keys or decoder messages leaking                         | Views never contain a storage key; rejections use five fixed words.                                                                                                                                 |

With S3 the browser uploads with a pre-signed URL that is good for one key, one
type, one size and five minutes. It can be used more than once in that time,
so the bucket must expire `uploads/` by a lifecycle rule
([ENVIRONMENT.md](./ENVIRONMENT.md)).

## Memberships

- Nobody changes their own role or status, or removes themselves.
- Since A-213 there are two roles, OWNER and WAITER, a membership may hold
  both (B16), and only the platform invites, disables or gives and takes
  roles (the service refuses a roles change from anyone else, whatever the
  matrix says; taking a role away ends the member's realtime connections at
  once) (`canManageRole` still forbids anything
  else, no privilege escalation). The owner and the waiter pause a table or
  the venue (`table.ordering`, `venue.ordering`); the owner alone changes a
  price (`menu.price`, If-Match, audited). A product's base price and the
  venue's reference date (A-225, `menu.base_price`, If-Match, audited) are the
  owner's and the platform's; the waiter gets 403, a non-member 404.
- The last active OWNER cannot be removed, demoted or disabled. Membership
  changes of a venue are serialised by a row lock, so two owners cannot remove
  each other at the same moment.
- The acting member's role is read again inside the transaction. The same
  holds for every change to tables and QR codes: the transaction first takes a
  lock on the venue row (shared; membership changes take it exclusively) and
  re-checks the permission. Lock order everywhere: venue row, then table row.

## Reports (phase 9)

- Analytics and the audit log are for `analytics.read` / `audit.read` (owners
  and managers); RLS keeps every query inside the venue.
- The audit log answer never carries the IP hash, the user agent or a guest
  session id; before/after are shown as text, never as HTML.
- Aggregates are written only by the worker function; the API role may only
  read them, the worker role can only call the function.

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
  `venue.updated`, `venue.legal_updated`, `table.created`, `table.updated`,
  `table.deleted`, `qr.created`, `qr.rotated`, `qr.revoked`, `qr.exported`. Guest sessions are
  not audited row by row (volume); they are rows of their own. Payloads hold no e-mail address, no
  token and no raw IP.

## Headers

`helmet` with a restrictive Content-Security-Policy (`default-src 'none'`, the
API serves no HTML), `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, and HSTS in staging and production (where HTTPS
is guaranteed); every response is `Cache-Control: no-store`, except images
(`private, immutable`) and the guest menu (`private, no-cache`), both with
`Vary: Cookie`. No response gets an automatic ETag, and `If-None-Match` is
honoured only by the guest menu: elsewhere an ETag is a version for `If-Match`.
Image responses replace the CSP with `default-src 'none'; frame-ancestors
'none'; sandbox`.
The interactive API documentation relaxes the CSP for its own path only and is
not mounted in production.

## Secrets

- Configuration is validated at start-up and fails fast without ever printing
  a value ([ENVIRONMENT.md](./ENVIRONMENT.md)). Staging and production reject
  the documented development secrets and credentials.
- The running application has only the runtime database role. The owner role
  is used by migrations, seed and tests.
- CI scans the history with gitleaks and runs `pnpm audit --audit-level high`.
- **Security floors** (A-196): `pnpm deps:floors` fails when any installed
  copy (direct or transitive) of `next` or `sharp` is below the version that
  fixes every known advisory. Offline and deterministic; run by `pnpm check`,
  by CI right after the install and by the container build right after
  `pnpm install`, so a vulnerable version fails every build, every time. The
  audit alone did not: its level (`high`) is above the moderate Next.js
  advisories of November 2026, and its advisory database lagged GitHub's.
- **Audit exceptions expire** (A-200): an advisory the audit ignores is named
  by its single GHSA id in `pnpm.auditConfig.ignoreGhsas` and registered, with
  its reason and expiry, in `scripts/check-audit-exceptions.ts`;
  `pnpm deps:exceptions` (in `pnpm check` and CI) fails on anything
  unregistered or broader, and on any exception past its expiry. None today:
  the only one, `picomatch` GHSA-fc5q-39xc-vjpf, was removed on 2026-11-25
  after GitHub withdrew the advisory (2026-11-19); the audit and Trivy find
  nothing without it.

## Phase 10 hardening

- **Strict CSP on every page** (A-151): scripts only with the response's nonce
  (`'strict-dynamic'`), no `'unsafe-inline'`, no `'unsafe-eval'` in production;
  `<style>` needs the nonce too, only style attributes are inline;
  `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'none'`. Every page is
  rendered per request. E2E asserts the header, a nonce on every script tag,
  and zero CSP violations on staff, guest and admin pages (production and dev).
- **Rate limits on every change** (A-152), enforced by a route-table test.
- **HTTP server timeouts** against slow clients (headers 20 s, request 300 s,
  keep-alive 65 s); `X-Frame-Options: DENY` on the API.
- **Secrets**: gitleaks over the whole history (no finding); CI also scans the
  built browser bundle for any server secret value of the build environment
  (`pnpm --filter @tableflow/web check:bundle`); the web image build, which
  has no secrets, scans it for secret patterns instead (`--image`, A-177).
- **Supply chain**: `pnpm audit`'s moderate findings fixed (A-197); the one
  high finding with no fix, `picomatch` GHSA-fc5q-39xc-vjpf, was an
  exception (A-200) until its advisory was withdrawn, closed 2026-11-25; third-party GitHub
  Actions pinned to commits; Dependabot for npm and actions; k6 and gitleaks
  downloads verified against their published checksums.
- **Chaos** (A-153): Redis killed mid-service (`apps/api/test/chaos.test.ts`).
- **Load** (A-154): `pnpm load` (k6, see [TESTING.md](./TESTING.md)).
- The pen-test checklist with the evidence for each item:
  [SECURITY-CHECKLIST.md](./SECURITY-CHECKLIST.md).

## Phase 12: deployment

- **Transport**: staging and production refuse a database URL without a
  verifying `sslmode` and Redis without TLS (A-163). Verified in a TLS
  rehearsal: every database role connected over TLS.
- **Cookies**: both session cookies carry the `__Host-` prefix over HTTPS (A-161).
- **Images** (A-168): unprivileged user, read-only application files, no
  secret or `.env` in any layer, Trivy scan in CI, health checks.
- **Roles on a managed database** (A-166): generated passwords enforced,
  the owner without CREATEDB, CONNECT only for the three roles, SUPERUSER and
  BYPASSRLS checked on every run; the owner URL is given to `ops` jobs only.
- **First administrator** (A-167): no password ever known to anyone, a
  one-time link, MFA at first sign-in, audited.
- **`ops verify`** after every migration and restore: migrations, role
  attributes, RLS on every tenant table, integrity (A-165).

## Phase 13: production readiness

- **E-mail** over SMTP with mandatory TLS (A-170); `console` refused in
  staging and production. The SMTP password is redacted in logs.
- **MFA key rotation** (A-171): envelopes name their key; old keys only in
  `MFA_PREVIOUS_ENCRYPTION_KEYS` during a rotation; only the owner role may
  rewrite a confirmed factor's secret (database trigger).
- **Observability without data leaks** (A-173, A-174): metrics labels carry
  no ids or input; the metrics endpoint is a separate internal listener;
  traces drop URLs, query strings, client addresses and user agents before
  export; error reports carry no request data and scrubbed messages, rate
  capped. All three are tested for leaks.
- **GDPR operations** (A-175): pseudonymisation and export of staff through
  `ops` only (owner role), audited, refusing the last owner and the last
  platform administrator; the export excludes secrets and never goes to a log.
- **Venue pause** (A-172): one audited switch stops QR ordering for a venue.

## Known gaps (tracked, not hidden)

| Gap                                                                                                                                                                           | Where         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| The SMTP adapter has run against local servers only (TLS test server, Mailpit with STARTTLS); one real delivery through Brevo is on the checklist of DEPLOYMENT.md            | A-170, A-217  |
| No procedure for a lost second factor                                                                                                                                         | Q-07          |
| Failed logins of unknown e-mails grow the append-only audit table                                                                                                             | Q-08, Q-01    |
| Mail is sent from an in-process queue until the worker and outbox exist                                                                                                       | A-48          |
| No break-glass access for platform administrators (by design, later as an audited feature)                                                                                    | spec 8.2      |
| No account-level notification e-mail on password change, new sign-in or MFA lock                                                                                              | not specified |
| Container images are built and scanned in CI only (the sandbox cannot pull base images); an external penetration test                                                         | phase 13      |
| The S3 adapter has run against MinIO, not yet against Supabase Storage; one real upload is on the checklist of DEPLOYMENT.md                                                  | A-92, A-217   |
| Supabase's S3 keys open every bucket of the project (they cannot be limited to one), so the project holds nothing else                                                        | A-217         |
| One server: while it is down, TableFlow is down (back within 30 minutes, DEPLOYMENT.md section 10)                                                                            | A-217         |
| A file whose deletion from storage failed stays in the bucket (unreachable through the API) until a sweep exists; objects can appear under `uploads/` that no row refers to   | Q-12, A-76    |
| Images are served from the API origin, not from a separate domain or CDN (decided: they are private; sandboxing headers)                                                      | Q-13, A-217   |
| The guest menu is built from the database on every request (rate-limited, no server cache; ~150 menus/s on the 2-core test machine with everything on it)                     | A-89, A-154   |
| Someone inside a venue (on its Wi-Fi) can use up that address's scan budget and delay new scans from the same network for a few minutes; guests on mobile data are unaffected | A-57          |
| A `/t/<token>` link sent to a seated guest moves them to another table when opened; the web app must ask before switching                                                     | phase 7       |
| Orders and the audit log have no retention yet; pseudonymised staff stay referenced by id, with past user agents and IP HMACs in the audit log                                | Q-01, Q-19    |

| The outbox claim ranks every pending event on each call: fine for normal traffic and after the outages tested (chaos test); not measured after an outage of hours | A-108 |
| A socket opened at the very moment its session is revoked can stay open until the next re-check (at most 30 s); it carries no data | A-109 |
| Browsers may silence the board's alarm sound (iOS: calls, other apps, lock screen); the board then says the sound is off, and the visual alarm stays | A-116 |
