# Privacy (GDPR): what TableFlow processes, and what is still open

**EXTERNAL VALIDATION REQUIRED for everything legal in this document.** It
describes what the code does. It is input for a lawyer or data protection
adviser, not a statement of compliance. Nothing here claims that TableFlow
is GDPR-compliant because it is built this way.

## Roles (to be confirmed in the contracts)

Drafts for a lawyer: the two contracts in [legal/](legal/README.md), the pages
`/privatnost` and `/uvjeti` (A-218). **When this document changes, they change in
the same commit.**

- Each **venue** is the controller for the data of its guests and staff.
- **TableFlow** (the operator) is a processor and needs a data processing
  agreement (DPA, GDPR Art. 28) with every venue.
- Sub-processors of TableFlow (chosen in A-217), each needing its own DPA
  (**EXTERNAL VALIDATION REQUIRED**):

  | Company   | For                             | What it holds                                                                 | Where          |
  | --------- | ------------------------------- | ----------------------------------------------------------------------------- | -------------- |
  | Supabase  | database, image storage         | everything below                                                              | EU (Frankfurt) |
  | Hetzner   | the server                      | everything while it is processed; nothing is kept there but settings and logs | EU (Germany)   |
  | Brevo     | password and invitation e-mails | the address, the link, the venue's name                                       | EU             |
  | Backblaze | backups                         | everything, **encrypted with a key it does not have**                         | EU (Amsterdam) |
  | Sentry    | error reports, if switched on   | no personal data by design (below)                                            | EU (Frankfurt) |

  Supabase, Backblaze and Sentry are US companies with EU regions: the transfer
  question belongs to the same validation. The monitor only asks public
  addresses. A tracing backend (`OTEL_EXPORTER_OTLP_ENDPOINT`) is not used.

## What is processed

### Guests (no account)

| Data                                                                          | Where                                              | Why                                        | How long                                                                                                                                                                         |
| ----------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| guest session (random token, only its SHA-256 stored), table, times           | `guest_sessions`                                   | ordering from one table without an account | expires after the venue's TTL (default 180 min); the IP HMAC is removed and the row deleted `GUEST_SESSION_RETENTION_DAYS` (default 30) after expiry, unless orders reference it |
| client IP as HMAC (`IP_HASH_SECRET`), never the raw address                   | `guest_sessions.ip_hash`, rate-limit keys in Redis | abuse protection (rate limits)             | as above; Redis counters expire with their window                                                                                                                                |
| orders: items, quantities, prices                                             | `orders`, `order_items`, ...                       | the order itself                           | kept as the venue's order history (append-only); **retention period to be decided** (Q-19)                                                                                       |
| optional **free-text notes** (<= 280 characters): the order's and each line's | `orders.guest_note`, `order_item_notes`            | what the guest asks the staff for          | removed `ORDER_NOTE_RETENTION_DAYS` (default 30) after the order, or earlier on request (A-201); backups keep them until they expire. **EXTERNAL VALIDATION REQUIRED** (Q-19)    |
| the session cookie (`__Host-tf_guest`)                                        | the guest's browser                                | strictly necessary for the function        | session lifetime                                                                                                                                                                 |

**Location check (A-213 B15), per venue, off by default; only the platform
turns it on.** Where it is on, the basket asks the guest once per session,
before the first order (never to read the menu), with one sentence:
"Provjeravamo samo jeste li u kafiću. Lokacija se ne sprema i ne dijeli,
koristi se samo za ovu provjeru." and one button, "Dopusti lokaciju". The
phone's position is sent once (`POST /guest/session/location`); the server
computes the distance to the venue's point in memory and stores only the
**outcome** (`inside`, `outside`, `refused`, `unavailable`, or
`staff_allowed` when a waiter let the table through) and when, on the guest
session (`guest_sessions.location_outcome`, `location_checked_at`), so it
follows the session's retention above. There is no column a position could
go into; it is not logged, not in the audit log, not returned. A test
(`apps/api/test/location-check.test.ts`) sends unmistakable coordinates and
looks for them in every row of every table and every log line. The venue's
own point (`venues.latitude`, `longitude`) is the venue's data, entered by
the platform. The site allows the browser's location to its own pages only
(`Permissions-Policy: geolocation=(self)`). This describes what the software
does; it is **not** a statement that the check is lawful or sufficient:
**EXTERNAL VALIDATION REQUIRED** (open item 9) before any venue turns it on.

A note is free text: a guest can write anything into it, including personal
data and health data (an allergy, GDPR Art. 9). It is shown only to staff of
that venue and to the guest who wrote it. Under each note field the guest
reads "Za alergije se slobodno obratite i konobaru." (informs, does not
forbid). Erasure on request: the owner opens the order in the
administration and chooses "Obriši napomenu" (API
`POST /venues/:venueId/orders/:orderId/notes/redact`); the notes are gone at
once from the order, its lines and the stored idempotent answer, and the audit
log records that it happened (code and count only).

### Staff

| Data                                                                                            | Where                               | How long                                                                       |
| ----------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------ |
| e-mail, name, status, language (A-216)                                                          | `users`                             | while the account exists; then pseudonymised (below)                           |
| password (Argon2id hash only)                                                                   | `user_credentials`                  | until changed or pseudonymised                                                 |
| second factor (TOTP secret, AES-256-GCM encrypted), recovery codes (SHA-256)                    | `mfa_factors`, `mfa_recovery_codes` | until replaced or pseudonymised                                                |
| sessions: token SHA-256, IP HMAC, user agent, times                                             | `user_sessions`                     | deleted 30 days after they ended (`cleanup_expired_auth`)                      |
| security notifications (A-204, OWNER): kind, general kind of device, time; no IP, no user agent | `security_notifications`            | removed 30 days after the event                                                |
| reset tokens (SHA-256)                                                                          | `password_reset_tokens`             | deleted 7 days after expiry                                                    |
| invitations: invitee e-mail, roles                                                              | `venue_invitations`                 | kept (history of who was invited); the address is replaced on pseudonymisation |
| actions: who did what, IP HMAC, user agent                                                      | `audit_logs` (append-only)          | **no retention yet** (Q-01, Q-08)                                              |
| accepted orders, status changes (user id)                                                       | `orders`, `order_status_history`    | with the order history                                                         |

### Venues

Name, legal name, **OIB**, address, contact e-mail and phone. For a sole
trader (obrt) the OIB and contact data are personal data of a natural
person. A guest who scanned a code of the venue reads these details on
`/privatnost` and `/uvjeti` (`GET /guest/venue`, A-218); without a guest session
nobody does.

### Outside the database

- **Application logs**: one line per request with method, route pattern,
  status, duration, user id and venue id. No IP address, no e-mail, no
  cookie, no token, no body (pino redaction; tested). Retention is the log
  platform's setting: **to be decided** (proposal: 30 days).
- **Metrics** (Prometheus): counts and durations only; no ids, addresses or
  user input in labels (tested).
- **Traces** (optional, OTLP): method, route pattern, status, SQL with
  placeholders, Redis command names. No URL, query string, header, client
  address or user agent (scrubbed before export; tested).
- **Error reports** (optional, Sentry; API, worker and web, A-217): error type,
  scrubbed message, stack frames, route pattern, request id. No request data, user
  or IP. Before sending, the message loses: passwords, tokens, quoted text,
  notes, coordinates, e-mail and IP addresses, phone numbers, long ids; the
  address of a page becomes its pattern (`/t/[token]`). A browser never talks to
  Sentry: it tells our API, which keeps the sender's address to itself (tested).
- **E-mail** (SMTP provider): recipient address, the reset or invitation
  link (a one-time token), the venue name.
- **Theme cookies** (A-222), in the browser only: `tf_theme` (a guest's choice)
  and `tf_staff_theme` (the staff's, of that device), one year,
  `SameSite=Lax`, `Secure` over HTTPS. Each holds `auto`, `light` or `dark`
  and nothing else, and is set only when someone chooses in the menu.
  Functional, like the language cookies below.
- **Language cookies** (A-216), in the browser only: `tf_lang` (a guest's
  choice) and `tf_staff_lang` (the staff's), one year, `SameSite=Lax`,
  `Secure` over HTTPS. Each holds `hr` or `en` and nothing else: no
  identifier, no tracking, not shared with anyone, not stored on the server.
  Set when someone chooses a language (a guest's), and for staff also from
  the account at sign-in. They are functional; cookie classification is
  among the open points below.
- **Images**: menu photos uploaded by staff (EXIF removed on re-encoding);
  a photo can show a person (Q-12).

## Data subject requests (staff)

Guests are anonymous: TableFlow cannot tell which orders belong to a person
(no account, no e-mail, IP only as a keyed hash). A guest request has to go
through the venue with whatever the guest can identify (table, time); the
operator can then look at those orders.

For staff, through the venue (controller) or directly:

- **Access / portability**: `ops export-user --user-id <id> --out <file>`
  writes everything held about the person as JSON (mode 0600; never to the
  job log). Secrets (password hash, TOTP secret, token hashes, IP hashes)
  are not included. Hand the file over securely; do not keep copies.
- **Rectification**: there is no self-service profile editing yet; the
  operator corrects name or e-mail as owner (audited SQL, runbooks/incident.md
  "Fixing").
- **Erasure**: `ops pseudonymize-user --user-id <id> --confirm` (A-175).
  Rows that reference the person (orders they accepted, status changes,
  audit entries) are kept so the venue's history stays consistent; the
  person's e-mail and name are replaced, credentials, second factor,
  sessions and memberships are removed. It refuses the last owner of a
  venue in use and the last platform administrator (hand over first).
  **Remains after pseudonymisation**: the user id in the history and, in
  `audit_logs`, the IP HMAC and user agent of their past actions (the table
  is append-only; Q-01). Whether this satisfies an erasure request is
  **EXTERNAL VALIDATION REQUIRED**.

Find the user id: platform administrator view, or as owner
`SELECT id FROM users WHERE email = lower('<address>')`.

## Open (EXTERNAL VALIDATION REQUIRED)

1. The DPA between TableFlow and venues: a draft with the list of sub-processors
   exists ([legal/ugovor-o-obradi.md](legal/ugovor-o-obradi.md), A-218), not
   validated. DPAs with each sub-processor are still to be concluded.
2. Records of processing (Art. 30) for TableFlow as processor.
3. Retention periods: orders (Q-19), notes (`ORDER_NOTE_RETENTION_DAYS`,
   proposal 30 days, and the lawful basis for keeping a health note that
   long, A-201), audit log (Q-01, Q-08), application logs, backups (up to
   60 days, A-217: deleted and redacted data lives on in them until they
   expire; the copies of images are kept without an end and need a rule).
4. Whether pseudonymisation is enough for erasure of staff (above).
5. Breach notification: who tells whom, how fast (runbooks/incident.md).
6. Privacy notice for guests and staff: a draft is at `/privatnost` (A-218),
   linked under the menu, at the location question and on the sign-in pages.
   Its text, the legal basis and whether staff need a notice of their own are
   to be validated.
7. Cookies: strictly necessary ones (guest and staff session) and the two
   functional language cookies (A-216) and two theme cookies (A-222), set by
   the person's own choice;
   confirm that no consent banner is needed.
8. A CAPTCHA provider (Q-10) would be a new sub-processor that sees guests.
9. The location check (A-213 B15): the lawful basis, the notice to guests
   (the one sentence above is what the guest reads; whether it is enough is
   not decided here), and the retention of the outcome. Built and off by
   default; to be validated before any venue turns it on.
