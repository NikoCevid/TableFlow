# API

REST API of TableFlow, phases 2-4: authentication, venues, memberships, tables,
QR codes, guest sessions, menu administration, images, the guest menu, health.
Base path **`/api/v1`**. JSON only.

The machine-readable contract is the OpenAPI document, generated from the same
Zod schemas that validate requests:

- `GET /api/openapi.json`
- `GET /api/docs` (Swagger UI)

Both are **not mounted in production**. A test checks that the document
contains every route of the router.

## Conventions

| Topic          | Rule                                                                                                                                                                                                                                                                              |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication | Staff: session cookie `__Host-tf_session` over HTTPS (`tf_session` in local development; HttpOnly). Guests: a separate cookie (`tf_guest`, or `__Host-tf_guest` over HTTPS), set by scanning a QR code. Browser clients send requests with credentials. There is no bearer token. |
| CSRF           | POST/PUT/PATCH/DELETE must come from `WEB_ORIGIN` (`Origin` header). Other origins get 403 `ORIGIN_REJECTED`.                                                                                                                                                                     |
| Bodies         | `Content-Type: application/json`, at most 100 kB. Unknown properties are rejected (422). One exception: an image upload through the API is a raw body (see Images).                                                                                                               |
| Request id     | Send `X-Request-Id` (8-128 characters of `A-Z a-z 0-9 . _ -`) or one is generated. It is returned in the header and in every error.                                                                                                                                               |
| Concurrency    | Admin changes use `ETag` / `If-Match`: read first, send the ETag back. Missing or malformed: 422. Stale: 409 `VERSION_CONFLICT`. A version ETag is not a cache validator: `If-None-Match` is honoured only by `GET /guest/menu`.                                                  |
| Tenancy        | Staff routes are `/venues/:venueId/...`. The venue comes from the path, the role from the membership of the session's user. Guest routes are `/guest/...` and take no venue, table or session id at all: everything comes from the guest session.                                 |
| Money          | Every amount is an **integer in minor units** (cents) of the venue's currency: `350` is 3,50 EUR. Never a decimal, never text. The currency is stated once, at the top of the menu.                                                                                               |
| Texts          | Names and descriptions are objects by language, `{ "hr": "Kava", "en": "Coffee" }`: `hr` is required, `en`, `de`, `it` are optional. They are **plain text**: the client must encode them when it displays them.                                                                  |
| Caching        | Every response is `Cache-Control: no-store`, except images and the guest menu (both `private`, see there).                                                                                                                                                                        |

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
| `LOCATION_REQUIRED`   |   403   | a venue that checks guests' location (A-213 B15) and this session is not inside nor let through by staff                                                                                        |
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
      "roles": ["WAITER"],
      "permissions": [
        "venue.read",
        "table.read",
        "menu.read",
        "menu.availability",
        "order.read",
        "order.transition"
      ]
    }
  ]
}
```

`mfa.state` is `NOT_REQUIRED`, `VERIFIED`, `VERIFICATION_REQUIRED` or
`ENROLLMENT_REQUIRED`. While it is one of the last two, `memberships` is empty
and every other route answers 403 `MFA_REQUIRED`. `permissions` is for hiding
controls only; the server checks every permission again.

## Authentication (`/auth`)

| Method and path                          | Access                          | Body                               | Success                                                                                                  |
| ---------------------------------------- | ------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `POST /auth/login`                       | public                          | `{ email, password }`              | 200 session view, sets the cookie                                                                        |
| `POST /auth/logout`                      | signed in (MFA pending allowed) |                                    | 204, clears the cookie                                                                                   |
| `GET /auth/me`                           | signed in (MFA pending allowed) |                                    | 200 session view                                                                                         |
| `PUT /auth/locale`                       | signed in (MFA pending allowed) | `{ locale: "hr" \| "en" }`         | 204; the language of one's own interface and e-mails (A-216); `GET /auth/me` answers it as `user.locale` |
| `POST /auth/password/change`             | signed in                       | `{ currentPassword, newPassword }` | 204; every other session is signed out                                                                   |
| `POST /auth/password/forgot`             | public                          | `{ email }`                        | **always 202**, empty body                                                                               |
| `POST /auth/password/reset`              | public                          | `{ token, newPassword }`           | 204; every session is signed out; no sign-in                                                             |
| `POST /auth/mfa/enroll/start`            | signed in (MFA pending allowed) |                                    | 200 `{ secret, otpauthUri }` (shown once)                                                                |
| `POST /auth/mfa/enroll/confirm`          | signed in (MFA pending allowed) | `{ code }`                         | 200 `{ recoveryCodes: [10 codes] }` (shown once)                                                         |
| `POST /auth/mfa/verify`                  | signed in (MFA pending allowed) | `{ code }` or `{ recoveryCode }`   | 204                                                                                                      |
| `POST /auth/mfa/disable`                 | signed in (A-192)               | `{ password, code }`               | 204; other sessions end; 409 for a platform admin                                                        |
| `POST /auth/invitations/accept`          | public                          | `{ token, name, password }`        | 200 session view, sets the cookie                                                                        |
| `POST /auth/invitations/accept-existing` | signed in                       | `{ token }`                        | 200 session view (re-resolved)                                                                           |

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

| Method and path                 | Access                 | Body / query                                                    | Success                                                                                |
| ------------------------------- | ---------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `GET /venues`                   | signed in              |                                                                 | 200 list of the caller's active memberships                                            |
| `GET /venues/:venueId`          | `venue.read`           |                                                                 | 200 venue, `ETag: "<version>"`                                                         |
| `PATCH /venues/:venueId`        | `venue.update`         | any subset of the settings, **`If-Match`**                      | 200 venue, new `ETag`                                                                  |
| `PUT /venues/:venueId/ordering` | `venue.ordering`       | `{ orderingEnabled }`, **`If-Match`**                           | 200 venue, new `ETag`                                                                  |
| `POST /platform/venues`         | platform administrator | `{ id?, name, ownerEmail, sendEmail?, ...optional legal data }` | 201 `{ id, name, ownerInvitation, setupLink }`                                         |
| `GET /platform/venues`          | platform administrator | `?limit=1..100&offset=0..&q=`                                   | 200 `[{ id, name, legalName, city, status, createdAt, tableCount, hasPublishedPlan }]` |

`PATCH` fields: `name`, `address`, `city`, `postalCode`, `contactEmail`,
`contactPhone`, `timezone`, `acceptanceMode` (`AUTO` | `MANUAL`),
`businessDayCutoffMinutes` (0-1439), `guestSessionTtlMinutes` (15-1440),
`guestSessionIdleMinutes` (10-180, A-212 D),
`unacknowledgedAlertSeconds` (10-3600), the location check of A-213 B15
(`locationCheck`, `latitude` -90..90, `longitude` -180..180,
`locationRadiusM` 50-1000, default off and 150; the platform's only, even if
another role ever held `venue.update`: 403 `platform_only`; on needs both
coordinates: 422 `locationCheck: needs_position`), and, for owners only
(`venue.update_legal`), `legalName` and `oib`. A request that mixes an allowed
and a forbidden field is refused as a whole. `status`, `currency` and `country`
cannot be changed through this endpoint.

Optimistic concurrency:

1. `GET /venues/:venueId` returns `ETag: "7"` (the row version).
2. `PATCH` must send `If-Match: "7"`. Missing or malformed: 422. Stale: 409
   `VERSION_CONFLICT` with `details.current_version`; read again and retry.
3. A change that changes nothing keeps the version and writes no audit row.

`POST /platform/venues` creates the venue and the first owner's invitation in
one transaction (A-189, A-190): the invitation lasts 7 days (A-212) and its link comes
back once in `setupLink`; it is mailed only with `sendEmail: true` and real mail
set up. With `id` the request may be repeated: the same id is the same venue,
its owner's pending invitation replaced and a new link answered; an id another
venue has is 409 `venue_id_taken`. A platform administrator's own address as
`ownerEmail` is refused at once: 422 `VALIDATION_FAILED` with
`{ path: 'ownerEmail', message: 'platform_admin_email' }` (A-195). Accepting any
invitation as a signed-in platform administrator answers 404
`INVITATION_INVALID` and leaves it unused.

`POST /platform/venues/:venueId/menu/copy { fromVenueId, withPrices, withImages }`
(platform administrator, `platformWritePerUser`): 201 `{ categories, products,
modifierGroups, modifiers, images, withPrices }`. Copies the source's menu into
this venue's empty one as new rows (images as new files; without prices every
price is 0 and every product hidden), in one transaction; the source never
changes. 409 `menu_not_empty` or `same_venue`; 404 for an unknown source.

A platform administrator who is not a member may use the `/venues/:venueId`
routes that set a venue up (A-188): those whose permission is in
`PLATFORM_SETUP_PERMISSIONS` (venue data and settings, legal ones too; members
and invitations; tables and QR codes; the menu, its images and availability).
They answer exactly as for the venue's owner, and every change is audited as
`actor_type = PLATFORM`. Every other venue route (orders, events, analytics, the
audit log) answers them 404, as for anyone outside the venue.

- `GET /platform/venues?q=` searches names (a case-insensitive part of the name,
  plain text, at most 80 characters) and gives each venue's live tables and
  whether a floor plan is published.
- `PUT /venues/:venueId/ordering` (A-213, limit `staffWritePerUser`): "Zaustavi
  naručivanje" for the whole venue, and nothing else (any other field is 422).
  OWNER and WAITER (`venue.ordering`); the platform gets 404. Already so: 200,
  nothing written, whatever the `If-Match`. Audited and sent to staff and
  guests as `venue.ordering_changed`; a guest's new order is refused as on a
  paused table. Since A-213 `PATCH` (`venue.update`) is the platform's only,
  the guest-session times included.
- `PUT /venues/:venueId/base-price-date` (A-225, `menu.base_price`, `If-Match`):
  `{ basePriceReferenceDate }`, a day that is not in the future (venue's time
  zone). The only way to change it (`PATCH` refuses the field). No product's base
  price is rewritten. The same date again writes nothing. Audited as
  `venue.base_price_date_changed`.
- `GET /platform/venues?q=` matches a part of the name or the legal name,
  ignoring case and Croatian diacritics (`tf_fold`, A-213).
- `GET /venues/:venueId/setup` (`venue.update`: the platform): what
  the venue has for being set up, `{ menu: { categories, products, soldOut,
unpriced, modifierGroups }, tables: { total, withCode }, floorPlans: { total, published,
drafts }, staff: { OWNER, WAITER, pendingInvitations },
lastPlatformChange: { at, action, entityType, actorName } | null }`. Counts
  only; the last change is the newest PLATFORM entry of the venue's audit log.
- In `GET /venues/:venueId/audit`, a PLATFORM entry carries `actor` with the
  administrator's id and name as they are now (they are not members, so RLS hides
  their user row; the name comes from `audit_platform_actors()`).

`POST /auth/invitations/preview { token }` (public, `acceptInvitationPerIp`): 200
`{ venueName, roles, expiresAt }` of a usable invitation, nothing else about the
venue; 404 `INVITATION_INVALID` for an unknown, used, revoked or expired one. The
token travels in the body, never in a URL.

## The platform's product catalogue (A-194)

Platform administrators only (with their second factor); RLS lets nobody else
read or write it. Changes are rate limited by `catalogWritePerUser` and audited
with no venue as `actor_type = PLATFORM` (`catalog.*`).

| Route                                                | Body / query                                                                | Answer                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `GET /platform/catalog`                              |                                                                             | 200 `{ categories, items }` (live; at most 2000 items)          |
| `POST /platform/catalog/categories`                  | `{ id, name, sortOrder? }`                                                  | 201 the category, `ETag`                                        |
| `PATCH /platform/catalog/categories/:categoryId`     | `If-Match`; `{ name?, sortOrder? }`                                         | 200 the category                                                |
| `DELETE /platform/catalog/categories/:categoryId`    | `If-Match`                                                                  | 204; 409 `category_not_empty`                                   |
| `POST /platform/catalog/items`                       | `{ id, categoryId, name, description?, imageId? }`                          | 201 the item, `ETag`                                            |
| `PATCH /platform/catalog/items/:itemId`              | `If-Match`; any of those                                                    | 200 the item                                                    |
| `DELETE /platform/catalog/items/:itemId`             | `If-Match`                                                                  | 204 (soft: no longer offered; venues keep their products)       |
| `POST /platform/catalog/images`                      | `{ contentType, sizeBytes }`                                                | 201 `{ image, upload }` (as `/media`)                           |
| `PUT /platform/catalog/images/:imageId/content`      | the bytes (only `via: 'api'`)                                               | 204                                                             |
| `POST /platform/catalog/images/:imageId/complete`    |                                                                             | 200 the READY picture (WebP); 422 `image_rejected`              |
| `GET /platform/catalog/images/:imageId/content`      |                                                                             | the picture, `image/webp`                                       |
| `GET /platform/venues/:venueId/menu/catalog`         |                                                                             | 200 `{ categories, items: [{ …item, alreadyInMenu, target }] }` |
| `POST /platform/venues/:venueId/menu/catalog-import` | `Idempotency-Key`; `{ items: [{ catalogItemId, allowDuplicate? }] }` (1–50) | 201 `{ products, categoriesCreated, images, skipped }`          |

- Creates name their own `id`: the same id and body again answers the same row;
  another body is 409 `id_taken`. One live name per key (the Croatian name, case
  and spaces ignored, diacritics not): 409 `name_taken`.
- `target` is `{ kind: 'existing', categoryId, name, hidden }` or
  `{ kind: 'new', name }`: the venue's live category whose Croatian name has the
  same key (the first by sort order, then id), or one to be created.
- An import makes NEW products of the venue: price 0, hidden, on offer, with
  `catalog_item_id`; the picture copied as a new file of the venue. Items the
  venue already has a live product from are skipped (`already_in_menu`) unless
  `allowDuplicate`. All or nothing; the same key again replays the answer
  (`Idempotent-Replayed: true`), another body with it is 422
  `IDEMPOTENCY_CONFLICT`; an unknown or removed item is 422 at its path.

## Onboarding a venue: the calls in order (A-188 to A-190)

What the console's wizard and workspace call, for a platform administrator with
a second factor:

1. `POST /platform/venues { id, name, ownerEmail, ... }`: the venue and the
   owner's invitation (`setupLink` once; repeat with the same `id` safely).
2. `POST /platform/venues/:venueId/menu/copy` (optional): the menu.
3. `POST /platform/venues/:venueId/floor-plans`, `.../floor-plans/tables`,
   `PUT .../:planId/draft`, `POST .../:planId/publish`: the floor plan and its
   tables, which go live on publishing.
4. `POST /venues/:venueId/invitations { email, roles }`: each member of staff
   (`setupLink` once); `POST /platform/venues/:venueId/members/:memberId/login-link`
   for a new login later.
5. Settings, menu, tables and QR codes on the venue's own routes, within
   `PLATFORM_SETUP_PERMISSIONS`.

The people then use `POST /auth/invitations/preview` and
`POST /auth/invitations/accept` (and the second factor if their role needs it).

## Members and invitations (`/venues/:venueId`)

| Method and path                        | Permission       | Body                                 | Success                             |
| -------------------------------------- | ---------------- | ------------------------------------ | ----------------------------------- |
| `GET .../members`                      | `member.read`    |                                      | 200 list                            |
| `PATCH .../members/:memberId`          | `member.disable` | `{ roles?, status? }` (at least one) | 200 `{ id, role, roles, status }`   |
| `DELETE .../members/:memberId`         | `member.disable` |                                      | 204 (soft delete)                   |
| `GET .../invitations`                  | `member.read`    |                                      | 200 pending invitations, no tokens  |
| `POST .../invitations`                 | `member.invite`  | `{ email, roles, sendEmail? }`       | 201 invitation, `setupLink` (A-189) |
| `DELETE .../invitations/:invitationId` | `member.invite`  |                                      | 204                                 |

Rules enforced by the server:

- **Several roles per membership** (A-213 B16): `roles` is a non-empty list
  of distinct roles; the membership may do what any of them may (the union).
  Requests and answers carry `roles` only; the single `role` of the expand
  step is gone (contract step, `20261209120000_member_roles_contract`): a
  request that still sends `role` gets 422.
- Changing roles needs `member.change_role` **and is the platform's only**:
  anyone else gets 403 (`required_permission: member.change_role`). Taking a
  role away ends that member's realtime connections at once. Audited as
  `member.role_changed` with `before.roles`, `after.roles`, `granted`,
  `revoked`.
- Since A-213 the roles are OWNER and WAITER, and staff is the platform's:
  only it holds `member.invite`, `member.disable` and `member.change_role`.
  The owner reads members and pending invitations (`member.read`); a waiter
  gets 403.
- Nobody changes or removes their own membership.
- The last active OWNER cannot be removed, demoted or disabled (`LAST_OWNER`).
- A new invitation for an e-mail replaces the pending one. At most 50
  invitations may be pending per venue.
- Removing, disabling or demoting a member revokes the pending invitations that
  member issued and could no longer issue.
- A staff invitation lasts 7 days and is mailed; `setupLink` is null. A platform
  administrator's (A-189) lasts 7 days (A-212, was 24 hours) and answers `setupLink: { url,
expiresAt, emailed }` once (the token is in the URL fragment and never shown
  again); it is mailed only with `sendEmail: true` and real mail set up.
- `POST /venues/:venueId/invitations/:invitationId/reissue` (`member.invite`,
  `{ sendEmail? }`, limit `invitePerUser`): "Pošalji novi link" (A-212). The
  pending invitation (waiting or expired) is revoked and a new one for the same
  address and role is issued, in one transaction; 201 as `POST invitations`
  (a new id; `setupLink` for the platform, mailed for staff). Audited as
  `invitation.reissued` with the old id. 404 unknown, 403 a role the caller
  may not manage, 409 `invitation_not_pending` (accepted or revoked).

`POST /platform/venues/:venueId/members/:memberId/login-link` (platform
administrator, `{ sendEmail? }`, limit `loginLinkPerUser`): 201 `{ url,
expiresAt, emailed }`, a single-use `/reset-password#token=` link for 7 days (A-212).
Older links of the person stop working and all their sessions end. 404 for no
such active member of this venue; 409 `login_link_other_venues` or
`login_link_platform_admin` for someone the platform must not reset.

## Tables (`/venues/:venueId/tables`)

| Method and path               | Permission       | Body / headers                                                                               | Success                                        |
| ----------------------------- | ---------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `GET .../tables`              | `table.read`     |                                                                                              | 200 all live tables of the venue (at most 500) |
| `POST .../tables`             | `table.write`    | `{ number, name?, capacity?, area?, active?, orderingEnabled? }`                             | 201 `{ table, qrCode }` (see below)            |
| `POST .../tables/batch`       | `table.write`    | `{ kind: 'next' }` or `{ kind: 'range', from, to, capacity?, area? }`, **`Idempotency-Key`** | 201 `{ tables, skipped }` (A-212, see below)   |
| `GET .../tables/:id`          | `table.read`     |                                                                                              | 200 table, `ETag: "<version>"`                 |
| `PATCH .../tables/:id`        | `table.write`    | any subset of the fields, **`If-Match`**                                                     | 200 table, new `ETag`                          |
| `DELETE .../tables/:id`       | `table.write`    | **`If-Match`**                                                                               | 204 (soft delete)                              |
| `PUT .../tables/:id/ordering` | `table.ordering` | `{ orderingEnabled }`, **`If-Match`**                                                        | 200 table, new `ETag` (A-212 B, see below)     |

- `number` is the label on the table (1-16 characters, e.g. `7`, `T2`,
  `Šank 1`), unique among the live tables of the venue (409 `CONFLICT`,
  `table_number_taken`); it becomes free again when the table is deleted.
- `active: false` makes the table non-existent for guests (its code answers
  like an unknown one, its sessions are suspended). `orderingEnabled: false`
  pauses ordering on that table only.
- A table view has `hasActiveQrCode` and no code details; those need `qr.read`.
  `awaitingFloorPlan: true`: made on the floor plan editor and inactive until the
  plan is published (A-186).
- Creating a table also creates its QR code. The response's `qrCode.url`
  (`<web origin>/t/<token>`) is **shown once**; afterwards only the image
  contains it.
- Deleting is refused while the table has an unfinished order (409,
  `table_has_open_orders`). It revokes the table's codes and ends its guest
  sessions.
- A venue has at most 500 live tables (409, `too_many_tables`).
- `PUT .../tables/:id/ordering` (A-212 B, limit `staffWritePerUser`): pause or
  resume QR ordering on one table, and nothing else; any other field is 422.
  `table.ordering` is held by OWNER and WAITER (not the platform: 404). Already so: 200 as it is, nothing written, whatever the
  `If-Match`. Audited as `table.ordering_changed`. Seated guests keep their
  session and are told ordering is paused; a scan says so too
  (`ORDERING_PAUSED`).
- `POST .../tables/:id/location-pass` (A-213 B15, `table.ordering`, limit
  `staffWritePerUser`): the guests at this table now may order without the
  location check (sessions active now and not already cleared become
  `STAFF_ALLOWED`; a guest who scans later is asked as usual). 200
  `{ sessions }`. Audited as `table.location_pass` with the count only. 409
  `CONFLICT` `{ reason: "location_not_checked" }` where the venue does not
  check; the platform gets 404.
- Every change of a table (`PATCH`, `PUT .../ordering`) writes `table.changed`
  (staff only, payload `{ version }`): boards read the table again.
- **The floor plan follows** (A-212 B). A table made here (`POST`, `batch`)
  gets a place at once on a published floor plan of the venue, as a new
  published version written by the system, and in the plan's draft too when
  it is being edited:
  - the plan: the one holding the table it was copied from (`next`), else
    the one with tables of its area, else a plan named like its area, else
    the first;
  - the place: beside that table, or the last of its area, in the same row
    when there is room (40 cm for chairs); otherwise in the zone "Novi
    stolovi" at the bottom of the plan (made, or grown, for it);
  - audited as `floor_plan.table_placed` (actor SYSTEM, `caused_by` the
    user); one `floor_plan.changed` per plan and request.
  - A table deleted here leaves the published plan and the draft
    (`floor_plan.table_removed`). A venue without a published plan: nothing
    is placed. A table made or deleted on the editor is the editor's.
  - The plan's version goes up: an editor saving meanwhile gets 409 and
    reloads, so it never drops the table.
- `POST .../tables/batch` (A-212, limit `qrGeneratePerUser`), always with an
  `Idempotency-Key`: the same key and body answer the first answer again
  (`Idempotent-Replayed: true`) and make nothing; the same key with another
  body is 422.
  - `next` ("Dodaj još jedan"): a copy of the table added last (its capacity,
    area, `active`, `orderingEnabled`; not its name; a table awaiting its
    floor plan is not a model) under the next number in its format, the first
    free one: `05` → `06`, `9` → `10`, `A3` → `A4`, `Šank` → `Šank 2`; no
    table yet: `1`. 409 `no_next_table_number` if no number of that format
    fits in 16 characters.
  - `range` ("Dodaj više"): every number from `from` to `to` in `from`'s
    format (`1`–`10`, `01`–`12`, `A1`–`A5`; the same text before the digits),
    at most 50; numbers that exist are skipped and listed in `skipped`. 422
    `range_format`, `range_order`, `range_too_many`, `range_too_long` on `to`.
  - All tables of one request, with their QR codes, in one transaction; each
    audited as `table.created` (`batch: true`) and `qr.created`. The answer
    has **no QR URL** (it is stored for replays and a token is only ever stored
    as its hash): codes are printed from their images ("Ispiši QR kodove").

## QR codes (`/venues/:venueId/tables/:tableId/qr`)

Reading a code and its image needs `qr.read` (the owner and the platform);
issuing, rotating and revoking need `qr.manage` (the platform, A-213).

| Method and path      | Body / headers                               | Success                                                           |
| -------------------- | -------------------------------------------- | ----------------------------------------------------------------- |
| `GET .../qr`         |                                              | 200 `{ active, inGrace }`, `ETag: "<active code id>"` or `"none"` |
| `POST .../qr/rotate` | `{ graceMinutes?: 0..1440 }`, **`If-Match`** | 201 the new code with its `url` (shown once), new `ETag`          |
| `DELETE .../qr`      | **`If-Match`**                               | 204: every working code of the table is revoked                   |
| `GET .../qr/image`   |                                              | 200 `image/png` as an attachment (the active code)                |

For the print shop (A-221), under `/venues/:venueId/qr-export`, `qr.manage`
(the platform only):

- `GET`: `{ address, testAddress, tables: [{ id, number, name, hasActiveQrCode }] }`,
  the tables in use.
- `POST` `{ tableIds? }` (limit `qrExportPerUser`, at most 200 tables): 200
  `application/zip`. `X-Qr-Export-Omitted` names the tables left out, by reason,
  as URI-encoded JSON (`no_code`, `no_image`, `old_address`). 404 for a table that
  is not in use in this venue, 409 `no_printable_codes` when nothing is left.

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

## Floor plans (A-183)

Staff read what is published:

| Method and path                    | Permission   | Success                                                                                                                                                  |
| ---------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /venues/:venueId/floor-plans` | `table.read` | 200 `{ plans: [{ id, name, sortOrder, publishedNumber, document }], tables: [{ id, number, name, capacity, orderingEnabled, version }] }`; never a draft |

`tables` lists the live tables the plans place: an element whose table is not
listed was deleted after the publication and is not drawn. `floor_plan.changed`
or `table.changed` in the venue's events says to read again. A venue without a
plan gets empty lists. `orderingEnabled` and `version` serve the board's table
panel, which pauses ordering with `PUT .../tables/:id/ordering` (A-212 B).

Only a platform administrator changes anything, under
`/platform/venues/:venueId/floor-plans`. Any venue member gets 403; an unknown
venue 404; a venue that is not active 403. Every change is audited as
`actor_type = PLATFORM`.

| Method and path                 | Headers    | Body                      | Success                                                                                                   |
| ------------------------------- | ---------- | ------------------------- | --------------------------------------------------------------------------------------------------------- |
| `GET /`                         |            |                           | 200 summaries: `{ id, name, sortOrder, state, publishedNumber, hasDraft, version, createdAt, updatedAt }` |
| `POST /`                        |            | `{ name, sortOrder? }`    | 201 detail (summary + `draft`, `published`): UNLOCKED, with an empty draft                                |
| `GET /:planId`                  |            |                           | 200 detail, `ETag: "<version>"`                                                                           |
| `PATCH /:planId`                | `If-Match` | `{ name?, sortOrder? }`   | 200 detail                                                                                                |
| `DELETE /:planId`               | `If-Match` |                           | 204 (soft); its tables stay                                                                               |
| `POST /:planId/unlock`          | `If-Match` |                           | 200 `{ changed, plan }`: a draft starts from the published version                                        |
| `PUT /:planId/draft`            | `If-Match` | the document              | 200 `{ changed, version }`; the same document again: `changed: false`; not audited                        |
| `POST /:planId/publish`         | `If-Match` |                           | 200 `{ changed, plan }`: the draft becomes the published version, LOCKED                                  |
| `POST /:planId/discard-draft`   | `If-Match` |                           | 200 `{ changed, plan }`: back to the published version, LOCKED                                            |
| `GET /tables`                   |            |                           | 200 the venue's tables                                                                                    |
| `POST /tables`                  |            | as `POST .../tables`      | 201 `{ table, qrCode }` (the URL is shown once)                                                           |
| `PATCH /tables/:tableId`        | `If-Match` | as `PATCH .../tables/:id` | 200 the table                                                                                             |
| `DELETE /tables/:tableId`       | `If-Match` |                           | 204 (soft); 409 `table_has_open_orders` while orders are in play                                          |
| `GET /tables/:tableId/qr/image` |            |                           | 200 `image/png` as an attachment                                                                          |

The document:

```json
{
  "schemaVersion": 1,
  "width": 2000,
  "height": 1200,
  "elements": [
    {
      "id": "<uuid>",
      "type": "table",
      "shape": "round",
      "tableId": "<uuid>",
      "x": 100,
      "y": 100,
      "w": 80,
      "h": 80,
      "rotation": 0
    }
  ]
}
```

- Units are centimetres. `width`/`height` 100-20000; `x`, `y` from 0, and an
  element stays inside the plan; `w`, `h` 10-20000; `rotation` 0-359; integers
  only. At most 400 elements, drawn in array order.
- Types: `table` (`shape`: `round`, `square`, `rectangle`; `tableId`; round and
  square are as wide as high), `zone` (`material`: `wood`, `tile`, `terrace`,
  `carpet`), `label` (`text`, 1-60 characters of plain text, `<` and `>` refused),
  and `wall`, `door`, `window`, `bar`, `bar_stool`, `wc`, `kitchen`, `plant`,
  `pillar` with no further fields. Unknown fields and types: 422.
- Errors: 409 `VERSION_CONFLICT`; 409 `CONFLICT` with `reason` `floor_plan_locked`,
  `floor_plan_never_published`, `floor_plan_name_taken`, `too_many_floor_plans`, or
  `table_on_another_floor_plan` with `table_ids`; 422 `unknown_table` with
  `table_ids`: a table that is not a live table of this venue.
- `unlock` and `discard-draft` when it is already so: 200 `changed: false`,
  whatever version was sent.
- Rate limit `floorPlanWritePerUser` 600 / 10 min (fails open); creating a table
  `qrGeneratePerUser`.
- A table created here is `active: false, awaitingFloorPlan: true` (A-186): its QR
  code answers `QR_INVALID` until a publication places it, which switches it on.
  `PATCH` with `active` (here or on the venue's route) ends the wait.

## Menu administration (`/venues/:venueId`)

`PATCH .../products/:productId/availability` needs only `menu.availability` (every
role, A-184) and takes `{ available }`, nothing else: 200
`{ changed, id, available, version }`. No `If-Match`; the same state again is
`changed: false` with no audit and no event. A change is audited
(`product.availability_changed`) and announced to staff and to every guest socket
of the venue. Rate limit `menuWritePerUser`.

Reading needs `menu.read` (every role), changing needs `menu.write` (owner,
manager). Every `PATCH` and `DELETE` requires `If-Match`. Every answer of one
item carries its `ETag` and a `version`.

| Method and path                                              | Body                                                                                                           | Notes                                                                                            |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET /menu`                                                  |                                                                                                                | Everything in one answer: `{ currency, categories, products, modifierGroups }`, hidden items too |
| `GET /categories`, `GET /categories/:id`                     |                                                                                                                | In display order                                                                                 |
| `POST /categories`                                           | `{ name, sortOrder?, active? }`                                                                                | 201                                                                                              |
| `PATCH /categories/:id`                                      | any of the above                                                                                               |                                                                                                  |
| `DELETE /categories/:id`                                     |                                                                                                                | 204; 409 `category_has_products` while it has products                                           |
| `GET /products?categoryId=`, `GET /products/:id`             |                                                                                                                |                                                                                                  |
| `POST /products`                                             | `{ categoryId, name, priceGross, description?, imageId?, active?, available?, sortOrder?, modifierGroupIds? }` | 201                                                                                              |
| `PATCH /products/:id`                                        | any of the above; `description` and `imageId` accept `null`                                                    | `modifierGroupIds` replaces the list, in display order                                           |
| `DELETE /products/:id`                                       |                                                                                                                | 204 (soft: past orders keep it)                                                                  |
| `GET /modifier-groups`, `GET /modifier-groups/:id`           |                                                                                                                | With their modifiers                                                                             |
| `POST /modifier-groups`                                      | `{ name, minSelect?, maxSelect?, sortOrder?, active? }`                                                        | 201; defaults: optional (`0`), at most one (`1`)                                                 |
| `PATCH /modifier-groups/:id`                                 | any of the above                                                                                               | `minSelect <= maxSelect` is checked against the stored values                                    |
| `DELETE /modifier-groups/:id`                                |                                                                                                                | 204, with its modifiers; 409 `modifier_group_in_use` while a product offers it                   |
| `POST /modifier-groups/:id/modifiers`                        | `{ name, priceDeltaGross?, active?, available?, sortOrder? }`                                                  | 201                                                                                              |
| `GET`, `PATCH`, `DELETE /modifier-groups/:id/modifiers/:mid` |                                                                                                                | `If-Match` is the modifier's own ETag                                                            |

- `active`: shown to guests at all. `available`: can be ordered right now
  ("sold out" when false). An inactive category hides its products.
- A body that names something that does not exist in this venue (a category,
  an image, a modifier group) is answered 422 with the field:
  `{ "issues": [{ "path": "imageId", "message": "unknown_image" }] }`
  (`unknown_category`, `unknown_image`, `image_not_ready`,
  `unknown_modifier_group`, `min_exceeds_max`).
- Base price (A-225): a product carries `basePriceGross` and `basePriceDate`, both
  or neither (null). `PUT /products/:id/base-price` (`menu.base_price`,
  `If-Match`) takes `{ basePriceGross, basePriceDate? }`: without a date, the
  product's own date stays, or the venue's reference date is taken;
  `basePriceGross: null` removes both. A date in the future is 422. `POST` and
  `PATCH /products` (platform) take the same two fields. A new product without
  them gets its price and today's date when it is introduced on the reference
  date or after it; one made without a price (0) gets them with its first price. Any other
  change of the price leaves them alone. Audited as `product.base_price_changed`.
  `GET /menu` also answers the venue's `basePriceReferenceDate`.
- 409 `CONFLICT` with `{ "reason": "too_many_products", "limit": 1000 }` (and
  `too_many_categories`, `too_many_modifier_groups`, `too_many_modifiers`) at
  the limits of a venue.
- 429 `RATE_LIMITED` beyond 600 changes per user in 10 minutes.
- A price change is written to the audit trail as its own entry.

## Images (`/venues/:venueId/media`)

Uploading one image takes three calls. Only then can it be attached to a
product (`imageId`).

| Method and path             | Access       | Body                                                         | Success                                                 |
| --------------------------- | ------------ | ------------------------------------------------------------ | ------------------------------------------------------- |
| `POST /media`               | `menu.write` | `{ contentType, sizeBytes }` (JPEG, PNG or WebP, max 10 MiB) | 201 `{ media, upload }`                                 |
| `PUT /media/:id/content`    | `menu.write` | the file itself (raw body)                                   | 204; only when `upload.via` is `"api"`                  |
| `POST /media/:id/complete`  | `menu.write` |                                                              | 200 the READY image                                     |
| `GET /media?limit=&cursor=` | `menu.read`  |                                                              | 200 `{ items, nextCursor }`: READY images, newest first |
| `GET /media/:id`            | `menu.read`  |                                                              | 200 the image's record                                  |
| `GET /media/:id/content`    | `menu.read`  |                                                              | 200 the image (`image/webp`)                            |
| `DELETE /media/:id`         | `menu.write` |                                                              | 204; 409 `image_in_use` while a product shows it        |

```json
{
  "media": {
    "id": "...",
    "status": "PENDING",
    "contentType": "image/jpeg",
    "sizeBytes": 35832,
    "width": null,
    "height": null,
    "createdAt": "...",
    "contentPath": null
  },
  "upload": {
    "via": "api",
    "method": "PUT",
    "url": "/api/v1/venues/<venue>/media/<id>/content",
    "headers": { "content-type": "image/jpeg" },
    "expiresAt": "2026-10-06T23:15:16.865Z"
  }
}
```

1. **Announce** the file's type and exact size.
2. **Send the bytes** with `upload.method` to `upload.url`, with exactly
   `upload.headers`, within 5 minutes.
   - `via: "storage"`: `url` is an absolute pre-signed URL of the object
     storage. Send the file there **without credentials** (no cookie).
   - `via: "api"`: `url` is a path of this API. Send the file as the raw body,
     with the session cookie. `Content-Length` is required and must equal the
     announced size.
3. **Complete.** The server inspects the file and re-encodes it. The answer is
   the READY image: always WebP, at most 1600 px on its longer side, without
   any metadata of the original. `contentPath` is where to fetch it.

- 422 `VALIDATION_FAILED` `{ "reason": "image_rejected", "why": ... }` when the
  file is not an acceptable image (`unsupported_type`, `corrupt`,
  `too_many_pixels`, `too_large`, `empty`). The upload is closed: announce a
  new one.
- 409 `CONFLICT` with a `reason`: `upload_missing` (nothing was sent yet; send
  and complete again), `upload_expired`, `processing_in_progress` (it is being
  completed right now; `Retry-After`), `direct_upload_required` (a `PUT`
  through the API where the storage takes uploads itself), `too_many_images`.
- 404 `NOT_FOUND`: no such image here, also when it was deleted while it was
  being completed.
- 429 `RATE_LIMITED`: more than 300 upload calls per user in 10 minutes, or
  `{ "reason": "image_queue_full" }` when the server is busy with other
  images (`Retry-After`).
- Completing a READY image again answers it (idempotent).
- Image answers are `Cache-Control: private, max-age=604800, immutable`.
  Paths are relative to the API origin.

## Guest (`/guest`)

| Method and path        | Access        | Body                      | Success                                                                                                        |
| ---------------------- | ------------- | ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `POST /guest/sessions` | public        | `{ token, switchTable? }` | 201 guest view, sets the guest cookie; 200 (no new cookie) if this browser already has a session for this code |
| `GET /guest/session`   | guest session |                           | 200 guest view                                                                                                 |
| `GET /guest/venue`     | guest session |                           | 200 the café's name, legal name, OIB, address, contact and session length, for the legal pages (A-218)         |
| `GET /guest/menu`      | guest session |                           | 200 the menu on offer (below); 304 with `If-None-Match`                                                        |
| `GET /guest/media/:id` | guest session |                           | 200 an image the menu shows (`image/webp`)                                                                     |

```json
{
  "venue": { "name": "Kafić Demo", "currency": "EUR" },
  "table": { "number": "7", "name": "Kod prozora" },
  "expiresAt": "2026-10-06T20:27:29.606Z",
  "orderingEnabled": true,
  "location": { "required": false, "outcome": null }
}
```

**Location check** (A-213 B15, per venue, off by default; only the
platform turns it on). `location.required`: the venue takes orders only from
guests checked to be in it. `location.outcome`: this session's check so far
(`INSIDE`, `OUTSIDE`, `REFUSED`, `UNAVAILABLE`, `STAFF_ALLOWED`, or null).

- `POST /guest/session/location` (guest session; limits
  `guestLocationPerSession`, `guestLocationPerIp`, both failing closed):
  `{ latitude, longitude, accuracy }` (degrees, metres) or
  `{ outcome: "REFUSED" | "UNAVAILABLE" }`. 200 `{ outcome }`. The server
  computes the distance to the venue's point and keeps only the outcome and
  when; the position is never stored, logged, audited or returned. An
  accuracy coarser than the radius is `UNAVAILABLE`; the edge of the radius
  is inside. A session already `INSIDE` or `STAFF_ALLOWED` keeps it (asked
  once). 409 `CONFLICT` `{ reason: "location_not_checked" }` where the venue
  does not check; 422 names fields, never values.
- Reading the menu is never refused for it; `POST /guest/orders` answers 403
  `LOCATION_REQUIRED` until the session is `INSIDE` or `STAFF_ALLOWED`.

- The web app's `/t/<token>` page posts the token and then **replaces the URL**,
  so the token does not stay in the address bar or the history.
- 404 `QR_INVALID` for every code that cannot be used, whatever the reason.
  409 `ORDERING_PAUSED` when the code is valid but ordering is paused on that
  table (no session is created).
- 401 `SESSION_EXPIRED` when the session has ended (time, a rotated code, a
  deactivated table, or it made room for newer guests at a crowded table):
  show "scan the code again". With `details.reason` when the guest is told
  why (A-212 D): `idle` (no activity for the venue's
  `guestSessionIdleMinutes`; an order still in play keeps the session),
  `nobody_at_table` (staff rejected its order with that reason), `lifetime`
  (the venue's `guestSessionTtlMinutes` since the scan, 180 by default; an
  order in play does not stretch it, A-212) or `table_finished` ("Dovršeno"
  for its table delivered its orders, A-212 C). Only the first answer
  carries it: it clears the cookie. 401 `UNAUTHENTICATED` when
  there is no guest session at all.
- 429 `RATE_LIMITED` with `Retry-After`. Guest limits fail closed: if the
  limiter is unavailable, guest endpoints answer 429.
- Scanning **another table's** code while this browser has a live session
  answers 409 `CONFLICT` `{ reason: "other_table", currentTable, scannedTable }`
  (the printed table numbers) and changes nothing. Ask the guest; to move,
  send the same token again with `switchTable: true` (a new session at the
  scanned table; the old one's orders are no longer followed in this
  browser). The same table's code (also a new code after a rotation) never
  asks.

### The guest menu

```json
{
  "currency": "EUR",
  "categories": [
    {
      "id": "...",
      "name": { "hr": "Kava" },
      "products": [
        {
          "id": "...",
          "name": { "hr": "Espresso", "en": "Espresso" },
          "description": null,
          "priceGross": 190,
          "basePriceGross": 170,
          "basePriceDate": "2026-09-10",
          "imagePath": "/api/v1/guest/media/<id>",
          "available": true,
          "modifierGroups": [
            {
              "id": "...",
              "name": { "hr": "Mlijeko" },
              "minSelect": 0,
              "maxSelect": 1,
              "modifiers": [
                {
                  "id": "...",
                  "name": { "hr": "Zobeno mlijeko" },
                  "priceDeltaGross": 50,
                  "available": true
                }
              ]
            }
          ]
        }
      ]
    }
  ]
}
```

- Everything is in display order. Only what is on offer is there: hidden
  categories, products, groups and modifiers are absent, and so are empty
  categories.
- `available: false` on a product: it is sold out, or one of its required
  groups has too few modifiers that can be chosen right now. Show it, do not
  let it be ordered. `available: false` on a modifier: show it, do not let it
  be chosen.
- Prices are informative. The server prices the order itself; what a
  guest pays is settled with the waiter, and none of this is a receipt.
- `ETag` plus `Cache-Control: private, no-cache`: always ask again with
  `If-None-Match` and expect 304 while nothing changed.
- `product.availability_changed` or `menu.changed` (A-214: a price, a name,
  a description, a product added or removed, a modifier changed; payload
  `{ type, id, version }` and nothing else) on the guest socket says to read
  it again.
- An order's lines carry the name twice (A-216): `productName` (Croatian, as
  ordered) and `productNameI18n` (every language the menu had then, or null on
  an order from before that); modifiers likewise `name` and `nameI18n`. The
  same on the staff's order.
- Images: `GET <imagePath>` with the guest cookie (an `<img>` on the web app
  does this by itself when the API and the web app are on the same site).

## Guest orders (`/guest/orders`)

| Method and path              | Access        | Body / headers                                   | Success                                                               |
| ---------------------------- | ------------- | ------------------------------------------------ | --------------------------------------------------------------------- |
| `POST /guest/orders`         | guest session | `Idempotency-Key: <uuid>` (required); body below | 201 the order (guest view); a replay adds `Idempotent-Replayed: true` |
| `GET /guest/orders`          | guest session |                                                  | 200 this session's orders, newest first (at most 50)                  |
| `GET /guest/orders/:orderId` | guest session |                                                  | 200 one of this session's orders; 404 for any other id                |

```json
{
  "items": [
    { "productId": "…", "quantity": 2, "modifierIds": ["…"], "note": "Bez laktoze" },
    { "productId": "…", "quantity": 1 }
  ],
  "guestNote": "Bez šećera",
  "expectedTotal": 880
}
```

- `guestNote` (the order's) and `items[].note` (one line's, A-201 part 2):
  optional, 1–280 characters after trimming, no control or invisible
  formatting characters (422 `VALIDATION_FAILED`, path `guestNote` or
  `items.N.note`). A line note is part of the request: the same
  `Idempotency-Key` with another note is 422 `IDEMPOTENCY_CONFLICT`. The
  same product with different notes is two lines. Both views carry
  `items[].note` (null for none). Notes can be removed later (retention, or
  on request), never changed: then `guestNote` and every `items[].note` are
  null, also in the answer a retry of the same key gets.
- **The client sends what it wants, never a price.** The server reads the
  current menu, checks that everything is orderable, prices it, snapshots
  names and prices and numbers the order (per venue and business day).
- `expectedTotal` is the total the guest was shown, in cents. It is a
  **consent check, not a price**: if the server's total differs, 409
  `PRICE_CHANGED` with `{ expectedTotal, totalGross, currency, items: [...] }`
  (the new amounts per line); show them and let the guest confirm again. A
  lowered price is a change too.
- 409 `PRODUCT_UNAVAILABLE` with `{ unavailable: [{ line, productId, modifierId? }] }`
  for a product or modifier that is sold out, switched off, deleted, in a
  hidden category, in a switched-off group, not offered with that product, or
  of another venue (indistinguishable on purpose).
- 422 `VALIDATION_FAILED` with `{ reason: "invalid_selection", issues: [{ path: "items.N.modifierIds", message: "too_few" | "too_many" | "duplicate_modifier", groupId }] }`
  when a group rule is broken; `{ reason: "order_too_large" }` when the total
  would exceed what an order may be.
- 403 `LOCATION_REQUIRED` (A-213 B15: the venue checks location and this
  session is not cleared).
- 409 `ORDERING_PAUSED` (paused on the table); 401 `SESSION_EXPIRED` (the
  session, its code, the table or the venue is no longer usable).
- 409 `CONFLICT` `{ reason: "too_many_open_orders", scope: "session" | "table", limit }`:
  too many orders not yet accepted (or, in AUTO mode, not yet seen by staff).
  Limits: `GUEST_OPEN_ORDERS_PER_SESSION_MAX`, `GUEST_OPEN_ORDERS_PER_TABLE_MAX`.
- 409 `CONFLICT` `{ reason: "busy_try_again" }` with `Retry-After: 1` when the
  database could not take the order in time. Nothing was created; **retry
  with the same `Idempotency-Key`**. The web app does so by itself, up to three
  attempts, before it tells the guest (A-185); the QR scan likewise.
- **`Idempotency-Key`**: one UUID per checkout, generated when the guest enters
  it and kept for retries. The same key with the same request (order of
  modifiers and of JSON keys does not matter) returns the stored 201 answer —
  the order **as it was when placed**; GET it for its current status. The
  same key with a different request: 422 `IDEMPOTENCY_CONFLICT`. Keys belong
  to one guest session and are kept 24 h. A failed attempt (409, 422) stores
  nothing, so the key can be reused after fixing the basket.
- In AUTO mode the answer is already `CONFIRMED` (version 1).
- The guest view has no table, session or staff ids and **no cancellation
  reason**. Amounts are informative: this is **not a receipt**; the guest pays
  the waiter at the venue's own register.
- Rate limits (fail closed): `guestOrderCreatePerSession` 10 / 10 min,
  `guestOrderCreatePerIp` 600 / 10 min; reads use the guest read limits.

## Orders (`/venues/:venueId/orders`)

| Method and path                         | Permission           | Body / headers                                          | Success                                                                                          |
| --------------------------------------- | -------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET .../orders`                        | `order.read`         | query below                                             | 200 `{ items, nextCursor }`, newest first                                                        |
| `GET .../orders/:orderId`               | `order.read`         |                                                         | 200 the order with `history`; `ETag: "<version>"`                                                |
| `POST .../orders/:orderId/transitions`  | `order.transition`   | `If-Match: "<version>"`; `{ to, reasonCode?, reason? }` | 200 `{ changed, order }`; `ETag` of the new version                                              |
| `POST .../orders/:orderId/acknowledge`  | `order.transition`   | `If-Match: "<version>"`                                 | 200 `{ changed, order }`                                                                         |
| `POST .../orders/:orderId/notes/redact` | `order.notes.redact` | none                                                    | 200 `{ redacted, order }`                                                                        |
| `POST .../tables/:tableId/finish`       | `order.transition`   | **`Idempotency-Key`**; `{ orderIds?, heldMs? }`         | 200 `{ tableId, delivered, stillWaiting, stillAccepted, sessionsEnded }` (A-212 C, A-214, below) |

Query: `limit`, `cursor`, `status=PENDING,CONFIRMED`, `active=true|false`
(not DELIVERED/CANCELLED), `businessDate=YYYY-MM-DD`, `tableId`. Or
`board=true`, with `limit` and `cursor` only (anything else: 422): the waiters'
board, that is every order nobody has dealt with, however old, and every
accepted order not yet delivered or cancelled (A-212 C: the 15-minute rule of
A-182 is gone; an accepted order stays until "Dovršeno").

- Every order carries `allowedTransitions`: what **the current user** may do
  now. Show only those buttons; the server checks again.
- Order flow (A-182): `PENDING → CONFIRMED | CANCELLED`, and an accepted order
  can only be cancelled, with a `reason`. An older order in IN_PREPARATION or
  READY can only be cancelled too: OWNER only. The
  database state machine still knows every status; the API does not make the
  other steps. `reason` and `reasonCode` are accepted only with
  `to: "CANCELLED"`. Delivering (CONFIRMED → DELIVERED, A-212 C) is never
  one order on this route: "Dovršeno" delivers a table's accepted orders
  together (below); `to: "DELIVERED"` here is 409 `INVALID_TRANSITION`.
- **"Dovršeno"** (A-212 C), `POST /venues/:venueId/tables/:tableId/finish`
  with an `Idempotency-Key` (422 without), limit `orderWritePerUser`, OWNER
  and WAITER (`order.transition`; the platform and another venue's
  staff get 404). In one transaction:
  - every accepted order of the table (CONFIRMED; an older IN_PREPARATION goes
    through READY) becomes DELIVERED, each its own version step and history
    entry by the member, and is acknowledged if nobody had;
  - every active guest session of the table ends (reason `table_finished`,
    audited `guest_session.ended` as SYSTEM with `caused_by`), except a
    session with an order still waiting to be accepted;
  - orders still waiting are not touched (`stillWaiting` counts them);
  - audit `table.finished` `{ delivered, still_waiting, sessions_ended }`;
  - events: `order.delivered` per order, then `table.finished` (staff only).
    The answer `delivered` holds the orders as they are now. The same key
    again answers the same with `Idempotent-Replayed: true`; the same key for
    another table is 422 `IDEMPOTENCY_CONFLICT`. Nothing to deliver: 200 with
    an empty `delivered`. Unknown table: 404.
  - **The body (A-214, optional):** `orderIds` (≤ 200 uuids) are the accepted
    orders the waiter saw when pressing "Dovršeno"; only those are delivered,
    and an accepted order not among them stays (`stillAccepted` counts them),
    with its guest session. `heldMs` (0–600000) is how long the board held the
    press (the 5 s of "Poništi"): a guest session that began within that time
    before the request is kept. Anything else in the body: 422
    `VALIDATION_FAILED`. The key's request includes the sorted `orderIds`, so
    the same key with other orders is `IDEMPOTENCY_CONFLICT`. Without a body:
    every accepted order, as before.
- Cancelling or rejecting (A-201): `reasonCode` is what the GUEST is told,
  one of `SOLD_OUT`, `NOT_SERVING_NOW`, `DUPLICATE`, `ASK_STAFF`, `OTHER`,
  `NOBODY_AT_TABLE` (A-212 D); the client translates it. `NOBODY_AT_TABLE`
  ("Nema nikoga za stolom") also ends the guest session that sent the order
  (audited as `guest_session.ended`); its guest's next request is 401
  `SESSION_EXPIRED` with `details.reason: "nobody_at_table"`. `reason` is the staff's own text (3–500), never
  shown to the guest: required when cancelling an accepted order, and with
  `OTHER` (422 `reason: required`). `reasonCode` is required with every
  `to: "CANCELLED"` (422 `reasonCode: required`; contract step of A-201,
  the database refuses it too, TF018). The order carries `cancelReasonCode`
  and each history entry `reasonCode` (null on cancellations older than the
  codes).
- **Removing the notes** (A-201 part 4), `POST .../notes/redact`: removes the
  order's `guestNote` and every `items[].note`, on the guest's request, in
  any status (DELIVERED and CANCELLED too). OWNER only
  (`order.notes.redact`; a platform administrator gets 404, as for every order
  route). It is **not a status change**: no `If-Match`, the version and the
  ETag stay, no outbox event (the board shows it on its next read), so a
  waiter holding the ETag is not disturbed. `redacted` is how many notes
  went (the order's own counts as one); repeated, `redacted: 0` and nothing
  is written. The order then carries `notesRedactedAt` and
  `notesRedactionReason` (`GUEST_REQUEST`, or `RETENTION` from the worker
  after `ORDER_NOTE_RETENTION_DAYS`). Audit `order.notes_redacted` with
  `{ reason, notes }`, never the text. Rate limit `orderWritePerUser`.
- Errors: 428/422 without `If-Match`; 409 `VERSION_CONFLICT` for a stale
  version (refetch and decide again); 409 `INVALID_TRANSITION` `{ from, to, allowed }`
  (also for a step outside the flow);
  403 `FORBIDDEN` when the role may not do it. Asking for the state the order
  is already in is a no-op: 200 `changed: false`.
- The first staff transition also records who saw the order first
  (`acknowledgedAt/By`).
- **acknowledge** = "I have seen it" for an order the venue accepted by itself
  (AUTO mode); it silences the unacknowledged-order alarm (phase 6) and bumps
  the version. A PENDING order cannot be acknowledged: 409 `INVALID_TRANSITION`
  `{ reason: "accept_or_reject_instead" }` — accept or reject it. Already
  acknowledged or finished: 200 `changed: false`.
- Each change writes the status history, an outbox event (`order.confirmed`,
  `order.cancelled`, `order.acknowledged`; payload `{ version, status }`; a floor
  plan writes `floor_plan.changed`, staff only, A-183) and, for a
  cancellation, an audit entry, all in one transaction.
- Rate limit `orderWritePerUser` 1200 / 10 min (fails open).

- Staff orders also carry `escalatedAt`: history only. The worker escalated
  orders until A-213; nothing does now, so it is null for every new order.
  The board shows "Čeka N min" from `createdAt` and the venue's alert time.
- Staff orders carry `cancelledFrom`: for a CANCELLED order, the status it
  was cancelled from, read from its status history. `PENDING` means it was
  rejected before anyone accepted it; any other status means it was cancelled
  after it was accepted. Null for every order that is not CANCELLED. The
  board's "Završeno" marks the order "Odbijena" or "Otkazana" by it (A-212 C
  follow-up). The guest's view does not carry it.

## Realtime events

| Method and path               | Permission   | Query                                       | Success                                   |
| ----------------------------- | ------------ | ------------------------------------------- | ----------------------------------------- |
| `GET /venues/:venueId/events` | `order.read` | `after` (seq), `limit` (1-500, default 200) | 200 `{ events, lastSeq, hasMore, reset }` |

- Without `after`: only `lastSeq`, the venue's latest event number. Remember
  it before loading the orders, then ask for what came after.
- `lastSeq` is always the venue's latest seq, also when `hasMore` is true:
  continue after the last event of the page.
- `reset: true`: the history after `after` is not complete any more (purged
  after `OUTBOX_RETENTION_HOURS`, or a number from elsewhere). Reload the
  orders.
- Events: `{ type, id, version, seq }` with `type` one of `order.created`,
  `order.confirmed`, `order.preparing`, `order.ready`, `order.delivered`,
  `order.cancelled`, `order.acknowledged` (`order.escalated` until A-213; and the
  venue's own events, such as `table.changed` and `table.finished`, staff
  only; the orders of a finished table come with their own
  `order.delivered`). Fetch the order
  if `version` is newer than the one you have.

### Socket.IO

- Path `/api/v1/realtime` on the API origin; transports WebSocket and long
  polling; the browser sends the cookie (`withCredentials: true`). The
  handshake is refused unless `Origin` is `WEB_ORIGIN`.
- Namespace `/staff`, with `auth: { venueId }`: an active member with
  `order.read` and a satisfied second factor. Namespace `/guest`: a live guest
  session. The root namespace is refused.
- Server to client: `event` (the shape above; guests get no `seq`, and only their own orders) and `ended` (`{ code }`, right
  before the server disconnects). Clients send nothing; anything sent is
  ignored.
- A refused handshake arrives as `connect_error` with `data.code`
  (`UNAUTHENTICATED`, `SESSION_EXPIRED`, `MFA_REQUIRED`, `NOT_FOUND`,
  `FORBIDDEN`, `ORIGIN_REJECTED`, `RATE_LIMITED`, `VALIDATION_FAILED`).
  `RATE_LIMITED` is worth retrying later; the others are not.
- Rate limit `realtimeConnectPerIp` 600 / min (staff fail open, guests fail
  closed).

## Health

| Method and path | Access | Answer                                                                                            |
| --------------- | ------ | ------------------------------------------------------------------------------------------------- |
| `GET /health`   | public | 200 `{ "status": "ok" }` while the process runs (liveness)                                        |
| `GET /ready`    | public | 200 or **503** `{ "status": "ok" \| "unavailable", "checks": { "postgres": ..., "redis": ... } }` |

In production the outside monitor asks `/ready`, and the worker's own `/ready` at
`https://<domain>/status/worker` (DEPLOYMENT.md, section 9).

## Error reports of the browser

`POST /client-errors` (public, A-217): `{ name, message, stack?, page }`, where
`page` is a pattern such as `/t/[token]`, never a real address. 204, also when
error reporting is switched off. Anything else in the body is 422. The report is
scrubbed and passed on without who sent it. Rate limit `clientErrorPerIp`
30 / 5 min, fails closed.

## Reports (`/venues/:venueId`, phase 9)

| Route            | Permission       | Query                                                                                                                                    | Answer                                                                                                                                                                                             |
| ---------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /analytics` | `analytics.read` | `from`, `to`: business dates, inclusive, at most 92 days                                                                                 | counts (placed, cancelled, delivered, accepted), `totalGross` and `averageGross` of accepted orders, top 10 products, orders per local hour (24), every day of the period, `computedAt`, `pending` |
| `GET /audit`     | `audit.read`     | `limit`, `cursor`, `action` (an action or a family), `entityType`, `from`/`to` (local days), `scope` (`important` or `all`, the default) | `{ items: [{ id, createdAt, action, entityType, entityId, actorType, actor, before, after, requestId, target }], nextCursor }`, newest first                                                       |

Analytics are read from the worker's aggregates, never computed from the
orders on request; `pending: true` means a day of the period changed and is
computed within a minute. Amounts are informative sums of order totals: not
receipts and not turnover for tax purposes. The audit log never returns the
IP hash, the user agent or a guest session id. Dates are `YYYY-MM-DD` in the
years 2000-2099.

Since A-223: `scope=important` keeps the actions in `IMPORTANT_AUDIT_ACTIONS`
(`@tableflow/shared`). A staff `actor` carries `roles`, its roles in the venue
now; `target` is `{ name }` of the staff member a `venue_member` entry is about,
read when the log is read (names of people are never stored in an entry), and
otherwise null. Entries about a product, a category, a modifier, a table or an
order keep what it was called then under `subject` in `after` (or `before`):
`{ name }`, `{ table: { number, name } }` or `{ order, table }`.

## Roles and permissions

| Permission                                                                                                                              | OWNER | WAITER | Platform (setup) |
| --------------------------------------------------------------------------------------------------------------------------------------- | :---: | :----: | :--------------: |
| `venue.read`, `table.read`, `menu.read`, `menu.availability`                                                                            |  yes  |  yes   |       yes        |
| `venue.ordering`, `table.ordering`, `order.read`, `order.transition`                                                                    |  yes  |  yes   |        no        |
| `member.read`, `qr.read`                                                                                                                |  yes  |   no   |       yes        |
| `menu.base_price`                                                                                                                       |  yes  |   no   |       yes        |
| `menu.price`, `order.cancel_started`, `order.notes.redact`, `audit.read`, `analytics.read`                                              |  yes  |   no   |        no        |
| `venue.update`, `venue.update_legal`, `member.invite`, `member.disable`, `member.change_role`, `table.write`, `qr.manage`, `menu.write` |  no   |   no   |       yes        |

Since A-213 there are two roles (MANAGER and KITCHEN were converted to
WAITER). The owner sees everything of the evening and changes only a price,
a base price and the venue's reference date (A-225), sold out, a table's and the venue's ordering, and notes on request; setting
the venue up is the platform's, which never sees orders, guests or analytics.
The source of truth is `packages/shared/src/permissions.ts`.

## Not in this phase

The guest UI (phase 7) and the admin UI (phase 8) use these same endpoints.
Since phase 8 every administration answer has a documented response schema
in OpenAPI (and the typed client), checked by `apps/api/test/contract.test.ts`.
Audit browsing and analytics: see Reports (phase 9).
