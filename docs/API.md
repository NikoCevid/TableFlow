# API

REST API of TableFlow, phases 2-3: authentication, venues, memberships, tables,
QR codes, guest sessions, health.
Base path **`/api/v1`**. JSON only.

The machine-readable contract is the OpenAPI document, generated from the same
Zod schemas that validate requests:

- `GET /api/openapi.json`
- `GET /api/docs` (Swagger UI)

Both are **not mounted in production**. A test checks that the document
contains every route of the router.

## Conventions

| Topic          | Rule                                                                                                                                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication | Staff: session cookie `tf_session` (HttpOnly). Guests: a separate cookie (`tf_guest`, or `__Host-tf_guest` over HTTPS), set by scanning a QR code. Browser clients send requests with credentials. There is no bearer token.                      |
| CSRF           | POST/PUT/PATCH/DELETE must come from `WEB_ORIGIN` (`Origin` header). Other origins get 403 `ORIGIN_REJECTED`.                                                                                                                                     |
| Bodies         | `Content-Type: application/json`, at most 100 kB. Unknown properties are rejected (422).                                                                                                                                                          |
| Request id     | Send `X-Request-Id` (8-128 characters of `A-Z a-z 0-9 . _ -`) or one is generated. It is returned in the header and in every error.                                                                                                               |
| Concurrency    | Admin changes use `ETag` / `If-Match`: read first, send the ETag back. Missing or malformed: 422. Stale: 409 `VERSION_CONFLICT`.                                                                                                                  |
| Tenancy        | Staff routes are `/venues/:venueId/...`. The venue comes from the path, the role from the membership of the session's user. Guest routes are `/guest/...` and take no venue, table or session id at all: everything comes from the guest session. |
| Caching        | Every response is `Cache-Control: no-store`.                                                                                                                                                                                                      |

### Errors

Always this envelope, never a stack trace or a submitted value:

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "...", "details": {}, "request_id": "..." } }
```

`message` is English and for developers; clients translate by `code`.

| Code                  | Status  | When (phase 2)                                                                                                                                                                                  |
| --------------------- | :-----: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VALIDATION_FAILED`   |   422   | body, query or `If-Match` invalid: `details.issues = [{ path, message }]` (message keys only)                                                                                                   |
| `VALIDATION_FAILED`   | 400/413 | malformed JSON / body too large                                                                                                                                                                 |
| `WEAK_PASSWORD`       |   422   | `details.violations`: `too_short`, `too_long`, `too_few_distinct_characters`, `equals_email`                                                                                                    |
| `UNAUTHENTICATED`     |   401   | no session, or an invalid one                                                                                                                                                                   |
| `SESSION_EXPIRED`     |   401   | the session timed out (the cookie is cleared)                                                                                                                                                   |
| `INVALID_CREDENTIALS` |   401   | login or current password refused, whatever the reason                                                                                                                                          |
| `MFA_INVALID_CODE`    |   401   | wrong, replayed or unknown second-factor code                                                                                                                                                   |
| `MFA_REQUIRED`        |   403   | the session must enrol or verify first: `details.mfa_state`                                                                                                                                     |
| `FORBIDDEN`           |   403   | no permission; `details.reason` or `details.required_permission` where useful                                                                                                                   |
| `ORIGIN_REJECTED`     |   403   | state-changing request from another origin                                                                                                                                                      |
| `NOT_FOUND`           |   404   | unknown route or resource, **or a venue the caller is not a member of**                                                                                                                         |
| `INVITATION_INVALID`  |   404   | unknown, used, revoked or expired invitation (one answer for all)                                                                                                                               |
| `TOKEN_INVALID`       |   400   | unknown, used or expired password reset token                                                                                                                                                   |
| `CONFLICT`            |   409   | `details.reason`, e.g. `mfa_already_enrolled`, `invitation_not_pending`, `too_many_pending_invitations`, `table_number_taken`, `table_has_open_orders`, `too_many_tables`, `no_working_qr_code` |
| `VERSION_CONFLICT`    |   409   | `If-Match` is stale: `details.current_version`, or `details.reason = "qr_code_changed"`                                                                                                         |
| `QR_INVALID`          |   404   | the scanned code cannot be used (one answer for every reason)                                                                                                                                   |
| `ORDERING_PAUSED`     |   409   | the code is valid, ordering is paused on that table                                                                                                                                             |
| `USER_EXISTS`         |   409   | accepting an invitation as a new user when the e-mail already has an account                                                                                                                    |
| `ALREADY_MEMBER`      |   409   | inviting or joining someone who is already a member                                                                                                                                             |
| `LAST_OWNER`          |   409   | the change would leave the venue without an active owner                                                                                                                                        |
| `RATE_LIMITED`        |   429   | with `Retry-After`; `details.reason = "mfa_locked"` when the second factor is locked, `"table_session_limit"` when a table cannot take another guest session                                    |
| `INTERNAL_ERROR`      |   500   | anything unexpected; details are in the server log under the request id                                                                                                                         |

## Session view

Several endpoints return the same object ("me"):

```json
{
  "user": { "id": "...", "email": "...", "name": "...", "isPlatformAdmin": false },
  "mfa": { "state": "NOT_REQUIRED", "enrolled": false, "required": false },
  "memberships": [
    {
      "venueId": "...",
      "venueName": "Kafić Demo",
      "venueStatus": "ACTIVE",
      "memberId": "...",
      "role": "WAITER",
      "permissions": ["venue.read", "table.read", "menu.read", "order.read", "order.transition"]
    }
  ]
}
```

`mfa.state` is `NOT_REQUIRED`, `VERIFIED`, `VERIFICATION_REQUIRED` or
`ENROLLMENT_REQUIRED`. While it is one of the last two, `memberships` is empty
and every other route answers 403 `MFA_REQUIRED`. `permissions` is for hiding
controls only; the server checks every permission again.

## Authentication (`/auth`)

| Method and path                          | Access                          | Body                               | Success                                          |
| ---------------------------------------- | ------------------------------- | ---------------------------------- | ------------------------------------------------ |
| `POST /auth/login`                       | public                          | `{ email, password }`              | 200 session view, sets the cookie                |
| `POST /auth/logout`                      | signed in (MFA pending allowed) |                                    | 204, clears the cookie                           |
| `GET /auth/me`                           | signed in (MFA pending allowed) |                                    | 200 session view                                 |
| `POST /auth/password/change`             | signed in                       | `{ currentPassword, newPassword }` | 204; every other session is signed out           |
| `POST /auth/password/forgot`             | public                          | `{ email }`                        | **always 202**, empty body                       |
| `POST /auth/password/reset`              | public                          | `{ token, newPassword }`           | 204; every session is signed out; no sign-in     |
| `POST /auth/mfa/enroll/start`            | signed in (MFA pending allowed) |                                    | 200 `{ secret, otpauthUri }` (shown once)        |
| `POST /auth/mfa/enroll/confirm`          | signed in (MFA pending allowed) | `{ code }`                         | 200 `{ recoveryCodes: [10 codes] }` (shown once) |
| `POST /auth/mfa/verify`                  | signed in (MFA pending allowed) | `{ code }` or `{ recoveryCode }`   | 204                                              |
| `POST /auth/invitations/accept`          | public                          | `{ token, name, password }`        | 200 session view, sets the cookie                |
| `POST /auth/invitations/accept-existing` | signed in                       | `{ token }`                        | 200 session view (re-resolved)                   |

Notes:

- Login answers `INVALID_CREDENTIALS` identically for every failure reason.
  Ten consecutive failures lock the account for 15 minutes.
- Five consecutive failed `mfa/verify` calls lock the second factor for 15
  minutes (429 `RATE_LIMITED`, `details.reason = "mfa_locked"`).
- Restarting enrolment replaces a pending secret. A confirmed factor cannot be
  replaced through the API.
- Reset and invitation tokens are 43 base64url characters and arrive in the
  fragment of the mailed link (`/reset-password#token=...`,
  `/invitation#token=...`). The web app reads the fragment and posts the token.
- `accept` creates a new account; if the e-mail already has one the answer is
  `USER_EXISTS` and the person must sign in and use `accept-existing`. The
  invitation must be addressed to the signed-in user's e-mail.

## Venues

| Method and path          | Access                 | Body / query                                   | Success                                     |
| ------------------------ | ---------------------- | ---------------------------------------------- | ------------------------------------------- |
| `GET /venues`            | signed in              |                                                | 200 list of the caller's active memberships |
| `GET /venues/:venueId`   | `venue.read`           |                                                | 200 venue, `ETag: "<version>"`              |
| `PATCH /venues/:venueId` | `venue.update`         | any subset of the settings, **`If-Match`**     | 200 venue, new `ETag`                       |
| `POST /platform/venues`  | platform administrator | `{ name, ownerEmail, ...optional legal data }` | 201 `{ id, name, ownerInvitation }`         |
| `GET /platform/venues`   | platform administrator | `?limit=1..100&offset=0..`                     | 200 basic venue data only                   |

`PATCH` fields: `name`, `address`, `city`, `postalCode`, `contactEmail`,
`contactPhone`, `timezone`, `acceptanceMode` (`AUTO` | `MANUAL`),
`businessDayCutoffMinutes` (0-1439), `guestSessionTtlMinutes` (15-1440),
`unacknowledgedAlertSeconds` (10-3600), and, for owners only
(`venue.update_legal`), `legalName` and `oib`. A request that mixes an allowed
and a forbidden field is refused as a whole. `status`, `currency` and `country`
cannot be changed through this endpoint.

Optimistic concurrency:

1. `GET /venues/:venueId` returns `ETag: "7"` (the row version).
2. `PATCH` must send `If-Match: "7"`. Missing or malformed: 422. Stale: 409
   `VERSION_CONFLICT` with `details.current_version`; read again and retry.
3. A change that changes nothing keeps the version and writes no audit row.

`POST /platform/venues` creates the venue and the first owner's invitation in
one transaction and mails the invitation. A platform administrator cannot open
`/venues/:venueId` routes (no membership: 404).

## Members and invitations (`/venues/:venueId`)

| Method and path                        | Permission       | Body                                | Success                              |
| -------------------------------------- | ---------------- | ----------------------------------- | ------------------------------------ |
| `GET .../members`                      | `member.read`    |                                     | 200 list                             |
| `PATCH .../members/:memberId`          | `member.disable` | `{ role?, status? }` (at least one) | 200 `{ id, role, status }`           |
| `DELETE .../members/:memberId`         | `member.disable` |                                     | 204 (soft delete)                    |
| `GET .../invitations`                  | `member.invite`  |                                     | 200 pending invitations, no tokens   |
| `POST .../invitations`                 | `member.invite`  | `{ email, role }`                   | 201 invitation (no token), mail sent |
| `DELETE .../invitations/:invitationId` | `member.invite`  |                                     | 204                                  |

Rules enforced by the server:

- Changing a `role` additionally needs `member.change_role` (OWNER).
- An actor manages only roles below their own reach: OWNER everyone, MANAGER
  only WAITER and KITCHEN. This applies to inviting, revoking an invitation,
  disabling, enabling and removing.
- Nobody changes or removes their own membership.
- The last active OWNER cannot be removed, demoted or disabled (`LAST_OWNER`).
- A new invitation for an e-mail replaces the pending one. At most 50
  invitations may be pending per venue.
- Removing, disabling or demoting a member revokes the pending invitations that
  member issued and could no longer issue.

## Tables (`/venues/:venueId/tables`)

| Method and path         | Permission    | Body / headers                                                   | Success                                        |
| ----------------------- | ------------- | ---------------------------------------------------------------- | ---------------------------------------------- |
| `GET .../tables`        | `table.read`  |                                                                  | 200 all live tables of the venue (at most 500) |
| `POST .../tables`       | `table.write` | `{ number, name?, capacity?, area?, active?, orderingEnabled? }` | 201 `{ table, qrCode }` (see below)            |
| `GET .../tables/:id`    | `table.read`  |                                                                  | 200 table, `ETag: "<version>"`                 |
| `PATCH .../tables/:id`  | `table.write` | any subset of the fields, **`If-Match`**                         | 200 table, new `ETag`                          |
| `DELETE .../tables/:id` | `table.write` | **`If-Match`**                                                   | 204 (soft delete)                              |

- `number` is the label on the table (1-16 characters, e.g. `7`, `T2`,
  `Šank 1`), unique among the live tables of the venue (409 `CONFLICT`,
  `table_number_taken`); it becomes free again when the table is deleted.
- `active: false` makes the table non-existent for guests (its code answers
  like an unknown one, its sessions are suspended). `orderingEnabled: false`
  pauses ordering on that table only.
- A table view has `hasActiveQrCode` and no code details; those need `qr.manage`.
- Creating a table also creates its QR code. The response's `qrCode.url`
  (`<web origin>/t/<token>`) is **shown once**; afterwards only the image
  contains it.
- Deleting is refused while the table has an unfinished order (409,
  `table_has_open_orders`). It revokes the table's codes and ends its guest
  sessions.
- A venue has at most 500 live tables (409, `too_many_tables`).

## QR codes (`/venues/:venueId/tables/:tableId/qr`)

All need `qr.manage` (OWNER, MANAGER).

| Method and path      | Body / headers                               | Success                                                           |
| -------------------- | -------------------------------------------- | ----------------------------------------------------------------- |
| `GET .../qr`         |                                              | 200 `{ active, inGrace }`, `ETag: "<active code id>"` or `"none"` |
| `POST .../qr/rotate` | `{ graceMinutes?: 0..1440 }`, **`If-Match`** | 201 the new code with its `url` (shown once), new `ETag`          |
| `DELETE .../qr`      | **`If-Match`**                               | 204: every working code of the table is revoked                   |
| `GET .../qr/image`   |                                              | 200 `image/png` as an attachment (the active code)                |

- A code view has `id`, `tokenPrefix`, `status`, `createdAt`, `rotatedAt`,
  `graceUntil` and `hasImage`. Never the token.
- **Rotate**: the printed code stops working at once (default) or after
  `graceMinutes`. With no grace period, older codes that were still inside a
  grace period end too. Guest sessions of a code end with it. The UI must ask
  for confirmation: the table needs a new print.
- `If-Match` must be the ETag of `GET .../qr` (the active code's id, or
  `"none"` for a table without one). A stale value is 409 `VERSION_CONFLICT`
  (`qr_code_changed`): someone else rotated in the meantime, or it was a double
  click.
- Rotating a table without a code simply issues one. Revoking a table without
  any working code is 409 (`no_working_qr_code`).
- The image is 404 for a table without an active code. Tables created by the
  development seed have codes but no stored image; rotate to get one.

## Guest (`/guest`)

| Method and path        | Access        | Body        | Success                                                                                                        |
| ---------------------- | ------------- | ----------- | -------------------------------------------------------------------------------------------------------------- |
| `POST /guest/sessions` | public        | `{ token }` | 201 guest view, sets the guest cookie; 200 (no new cookie) if this browser already has a session for this code |
| `GET /guest/session`   | guest session |             | 200 guest view                                                                                                 |

```json
{
  "venue": { "name": "Kafić Demo", "currency": "EUR" },
  "table": { "number": "7", "name": "Kod prozora" },
  "expiresAt": "2026-10-06T20:27:29.606Z",
  "orderingEnabled": true
}
```

- The web app's `/t/<token>` page posts the token and then **replaces the URL**,
  so the token does not stay in the address bar or the history.
- 404 `QR_INVALID` for every code that cannot be used, whatever the reason.
  409 `ORDERING_PAUSED` when the code is valid but ordering is paused on that
  table (no session is created).
- 401 `SESSION_EXPIRED` when the session has ended (time, a rotated code, a
  deactivated table, or it made room for newer guests at a crowded table):
  show "scan the code again". 401 `UNAUTHENTICATED` when there is no guest
  session at all.
- 429 `RATE_LIMITED` with `Retry-After`. Guest limits fail closed: if the
  limiter is unavailable, guest endpoints answer 429.
- Scanning another table's code moves the browser to that table (a new
  session). **The web app must ask before switching tables** when a session
  already exists.

## Health

| Method and path | Access | Answer                                                                                            |
| --------------- | ------ | ------------------------------------------------------------------------------------------------- |
| `GET /health`   | public | 200 `{ "status": "ok" }` while the process runs (liveness)                                        |
| `GET /ready`    | public | 200 or **503** `{ "status": "ok" \| "unavailable", "checks": { "postgres": ..., "redis": ... } }` |

## Roles and permissions

| Permission                                                                                                                                                         | OWNER | MANAGER | WAITER | KITCHEN |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :---: | :-----: | :----: | :-----: |
| `venue.read`, `table.read`, `menu.read`, `order.read`, `order.transition`                                                                                          |  yes  |   yes   |  yes   |   yes   |
| `venue.update`, `member.read`, `member.invite`, `member.disable`, `table.write`, `qr.manage`, `menu.write`, `order.cancel_started`, `audit.read`, `analytics.read` |  yes  |   yes   |   no   |   no    |
| `venue.update_legal`, `member.change_role`                                                                                                                         |  yes  |   no    |   no   |   no    |

The source of truth is `packages/shared/src/permissions.ts`.

## Not in this phase

Menu, orders, the event catch-up endpoint and the WebSocket gateway arrive with
phases 4-6. Header `Idempotency-Key` is reserved for them.
