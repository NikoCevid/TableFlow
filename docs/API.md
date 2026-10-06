# API

REST API of TableFlow, phase 2: authentication, venues, memberships, health.
Base path **`/api/v1`**. JSON only.

The machine-readable contract is the OpenAPI document, generated from the same
Zod schemas that validate requests:

- `GET /api/openapi.json`
- `GET /api/docs` (Swagger UI)

Both are **not mounted in production**. A test checks that the document
contains every route of the router.

## Conventions

| Topic          | Rule                                                                                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication | Session cookie `tf_session` (HttpOnly). Browser clients send requests with credentials. There is no bearer token.                                    |
| CSRF           | POST/PUT/PATCH/DELETE must come from `WEB_ORIGIN` (`Origin` header). Other origins get 403 `ORIGIN_REJECTED`.                                        |
| Bodies         | `Content-Type: application/json`, at most 100 kB. Unknown properties are rejected (422).                                                             |
| Request id     | Send `X-Request-Id` (8-128 characters of `A-Z a-z 0-9 . _ -`) or one is generated. It is returned in the header and in every error.                  |
| Concurrency    | Admin edits use `ETag` / `If-Match` (see `PATCH /venues/:venueId`).                                                                                  |
| Tenancy        | Staff routes are `/venues/:venueId/...`. The venue comes from the path, the role from the membership of the session's user. Nothing else is trusted. |
| Caching        | Every response is `Cache-Control: no-store`.                                                                                                         |

### Errors

Always this envelope, never a stack trace or a submitted value:

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "...", "details": {}, "request_id": "..." } }
```

`message` is English and for developers; clients translate by `code`.

| Code                  | Status  | When (phase 2)                                                                                          |
| --------------------- | :-----: | ------------------------------------------------------------------------------------------------------- |
| `VALIDATION_FAILED`   |   422   | body, query or `If-Match` invalid: `details.issues = [{ path, message }]` (message keys only)           |
| `VALIDATION_FAILED`   | 400/413 | malformed JSON / body too large                                                                         |
| `WEAK_PASSWORD`       |   422   | `details.violations`: `too_short`, `too_long`, `too_few_distinct_characters`, `equals_email`            |
| `UNAUTHENTICATED`     |   401   | no session, or an invalid one                                                                           |
| `SESSION_EXPIRED`     |   401   | the session timed out (the cookie is cleared)                                                           |
| `INVALID_CREDENTIALS` |   401   | login or current password refused, whatever the reason                                                  |
| `MFA_INVALID_CODE`    |   401   | wrong, replayed or unknown second-factor code                                                           |
| `MFA_REQUIRED`        |   403   | the session must enrol or verify first: `details.mfa_state`                                             |
| `FORBIDDEN`           |   403   | no permission; `details.reason` or `details.required_permission` where useful                           |
| `ORIGIN_REJECTED`     |   403   | state-changing request from another origin                                                              |
| `NOT_FOUND`           |   404   | unknown route or resource, **or a venue the caller is not a member of**                                 |
| `INVITATION_INVALID`  |   404   | unknown, used, revoked or expired invitation (one answer for all)                                       |
| `TOKEN_INVALID`       |   400   | unknown, used or expired password reset token                                                           |
| `CONFLICT`            |   409   | `details.reason`, e.g. `mfa_already_enrolled`, `invitation_not_pending`, `too_many_pending_invitations` |
| `VERSION_CONFLICT`    |   409   | `If-Match` is stale: `details.current_version`                                                          |
| `USER_EXISTS`         |   409   | accepting an invitation as a new user when the e-mail already has an account                            |
| `ALREADY_MEMBER`      |   409   | inviting or joining someone who is already a member                                                     |
| `LAST_OWNER`          |   409   | the change would leave the venue without an active owner                                                |
| `RATE_LIMITED`        |   429   | with `Retry-After`; `details.reason = "mfa_locked"` when the second factor is locked                    |
| `INTERNAL_ERROR`      |   500   | anything unexpected; details are in the server log under the request id                                 |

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

Guest endpoints (`/guest/...`), tables and QR codes, menu, orders, the event
catch-up endpoint and the WebSocket gateway arrive with phases 3-6. Header
`Idempotency-Key` is reserved for them.
