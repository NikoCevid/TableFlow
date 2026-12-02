# Privacy (GDPR): what TableFlow processes, and what is still open

**EXTERNAL VALIDATION REQUIRED for everything legal in this document.** It
describes what the code does. It is input for a lawyer or data protection
adviser, not a statement of compliance. Nothing here claims that TableFlow
is GDPR-compliant because it is built this way.

## Roles (to be confirmed in the contracts)

- Each **venue** is the controller for the data of its guests and staff.
- **TableFlow** (the operator) is a processor and needs a data processing
  agreement (DPA, GDPR Art. 28) with every venue.
- Sub-processors of TableFlow, each needing its own DPA and EU hosting:
  hosting (Q-18: containers, PostgreSQL, Redis), object storage (Q-11),
  e-mail delivery (SMTP provider, A-170), and optionally error tracking
  (Sentry, `SENTRY_DSN`) and a tracing backend (`OTEL_EXPORTER_OTLP_ENDPOINT`).
  Both optional ones are off unless configured.

## What is processed

### Guests (no account)

| Data                                                                          | Where                                              | Why                                        | How long                                                                                                                                                                         |
| ----------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| guest session (random token, only its SHA-256 stored), table, times           | `guest_sessions`                                   | ordering from one table without an account | expires after the venue's TTL (default 180 min); the IP HMAC is removed and the row deleted `GUEST_SESSION_RETENTION_DAYS` (default 30) after expiry, unless orders reference it |
| client IP as HMAC (`IP_HASH_SECRET`), never the raw address                   | `guest_sessions.ip_hash`, rate-limit keys in Redis | abuse protection (rate limits)             | as above; Redis counters expire with their window                                                                                                                                |
| orders: items, quantities, prices                                             | `orders`, `order_items`, ...                       | the order itself                           | kept as the venue's order history (append-only); **retention period to be decided** (Q-19)                                                                                       |
| optional **free-text notes** (<= 280 characters): the order's and each line's | `orders.guest_note`, `order_item_notes`            | what the guest asks the staff for          | removed `ORDER_NOTE_RETENTION_DAYS` (default 30) after the order, or earlier on request (A-201); backups keep them until they expire. **EXTERNAL VALIDATION REQUIRED** (Q-19)    |
| the session cookie (`__Host-tf_guest`)                                        | the guest's browser                                | strictly necessary for the function        | session lifetime                                                                                                                                                                 |

A note is free text: a guest can write anything into it, including personal
data and health data (an allergy, GDPR Art. 9). It is shown only to staff of
that venue (and, A-205 phase 2e, to the venue's paired kitchen tablet, for the
orders with a line of its station: it shows those lines' notes and the
order's note, where allergies are written) and to the guest who wrote it.
A paired tablet is not a person: it has no e-mail, sees nothing else, and is
revoked at once by the owner, a manager or the platform. Under each note field the guest
reads "Za alergije se slobodno obratite i konobaru." (informs, does not
forbid). Erasure on request: an owner or manager opens the order in the
administration and chooses "Obriši napomenu" (API
`POST /venues/:venueId/orders/:orderId/notes/redact`); the notes are gone at
once from the order, its lines and the stored idempotent answer, and the audit
log records that it happened (code and count only).

### Staff

| Data                                                                                                        | Where                               | How long                                                                       |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------ |
| e-mail, name, status                                                                                        | `users`                             | while the account exists; then pseudonymised (below)                           |
| password (Argon2id hash only)                                                                               | `user_credentials`                  | until changed or pseudonymised                                                 |
| second factor (TOTP secret, AES-256-GCM encrypted), recovery codes (SHA-256)                                | `mfa_factors`, `mfa_recovery_codes` | until replaced or pseudonymised                                                |
| sessions: token SHA-256, IP HMAC, user agent, times                                                         | `user_sessions`                     | deleted 30 days after they ended (`cleanup_expired_auth`)                      |
| security notifications (A-204, OWNER and MANAGER): kind, general kind of device, time; no IP, no user agent | `security_notifications`            | removed 30 days after the event                                                |
| reset tokens (SHA-256)                                                                                      | `password_reset_tokens`             | deleted 7 days after expiry                                                    |
| invitations: invitee e-mail, role                                                                           | `venue_invitations`                 | kept (history of who was invited); the address is replaced on pseudonymisation |
| actions: who did what, IP HMAC, user agent                                                                  | `audit_logs` (append-only)          | **no retention yet** (Q-01, Q-08)                                              |
| accepted orders, status changes (user id)                                                                   | `orders`, `order_status_history`    | with the order history                                                         |

### Venues

Name, legal name, **OIB**, address, contact e-mail and phone. For a sole
trader (obrt) the OIB and contact data are personal data of a natural
person.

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
- **Error reports** (optional, Sentry): error type, scrubbed message, stack
  frames, route pattern, request id. No request data, user or IP (tested).
- **E-mail** (SMTP provider): recipient address, the reset or invitation
  link (a one-time token), the venue name.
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

1. DPA template between TableFlow and venues; list of sub-processors; DPAs
   with each (hosting, storage, e-mail, optional Sentry/tracing).
2. Records of processing (Art. 30) for TableFlow as processor.
3. Retention periods: orders (Q-19), notes (`ORDER_NOTE_RETENTION_DAYS`,
   proposal 30 days, and the lawful basis for keeping a health note that
   long, A-201), audit log (Q-01, Q-08), application logs, backups (PITR
   retention means deleted and redacted data lives on in backups until they
   expire).
4. Whether pseudonymisation is enough for erasure of staff (above).
5. Breach notification: who tells whom, how fast (runbooks/incident.md).
6. Privacy notice for guests (shown where? the guest UI has no page for it
   yet) and for staff.
7. Cookies: only strictly necessary cookies are set (guest and staff
   session); confirm that no consent banner is needed.
8. A CAPTCHA provider (Q-10) would be a new sub-processor that sees guests.
