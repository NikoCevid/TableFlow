# Runbook: rotating secrets

When: on a schedule (yearly at least), when someone with access leaves, and
**at once** when a secret may have leaked (in a log, a screenshot, a commit;
gitleaks in CI catches the last one). Secrets live only in the secret store
of the platform, separate per environment; never in an image, the
repository or a ticket.

Best time: outside opening hours, after the business day ends (05:00) and
before venues open.

On the production server (A-217) the "secret store" is `env/*.env`, readable
only by the user `tableflow`. Change the value, `bash deploy.sh` (it restarts what
changed), then `bash save-settings.sh`. A database role's password: change it in
the URL of that role, run `bash provision-roles.sh`, then `bash deploy.sh` at once.
The Redis password stands in three files: `env/redis.env`, `env/api.env`,
`env/worker.env`. A new **age key** only counts for backups made after it: keep
the old one for as long as its backups are kept.

| Secret                                       | Effect of rotating                                                                                                                                                                          | How                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `MFA_ENCRYPTION_KEY`                         | none for users if done as below                                                                                                                                                             | [below](#mfa_encryption_key)                    |
| database role passwords (owner, app, worker) | new connections need the new password: roll the services right after                                                                                                                        | [below](#database-role-passwords)               |
| Redis password                               | as above, for `REDIS_URL`                                                                                                                                                                   | provider console, then roll api + worker        |
| `IP_HASH_SECRET`                             | rate-limit counters restart; IP correlation in audit/sessions breaks at the switch                                                                                                          | new value, roll the API                         |
| `IDEMPOTENCY_HASH_SECRET`                    | for 24 h, a retry of an order placed before the switch is refused with 422 `IDEMPOTENCY_CONFLICT` instead of replayed: never a second order, but the guest is asked to look at their orders | new value, roll the API in a quiet hour (A-203) |
| `SMTP_PASSWORD`                              | mail fails between the provider change and the roll (retried, then logged)                                                                                                                  | provider, secret store, roll the API            |
| S3 access key                                | uploads/images fail until rolled                                                                                                                                                            | create a second key, roll, delete the old one   |
| `SENTRY_DSN`, OTLP credentials               | reports/traces drop while mismatched (they are fire-and-forget)                                                                                                                             | vendor console, roll                            |

A session cookie is not a secret of the server: the database stores only its
SHA-256. A stolen session is revoked, not rotated (below).

## MFA_ENCRYPTION_KEY

The key encrypts every stored TOTP secret (AES-256-GCM, A-171). Envelopes
carry the id of their key (`v2.<key id>.…`), so old and new keys can work
side by side.

1. Generate the new key: `openssl rand -base64 32`. Store it in the secret
   store **next to** the old one; keep both backed up with the database
   backups (a restored database needs the key its envelopes were written
   with).
2. Deploy the API with `MFA_ENCRYPTION_KEY=<new>` and
   `MFA_PREVIOUS_ENCRYPTION_KEYS=<old>` (comma-separated if several). From
   now on new enrolments use the new key; existing factors still verify with
   the old one.
3. Run the one-off job (`ops` image, owner URL, same two variables):
   `ops reencrypt-mfa`. It rewrites every stored secret under the new key
   and prints a JSON report `{ total, alreadyCurrent, rewritten, skipped,
failed }`; exit code 1 if anything failed. It writes one audit row
   (`mfa.keys_rotated`, counts only). Re-running it is harmless.
4. `failed > 0` means an envelope no configured key can open (a key is
   missing from `MFA_PREVIOUS_ENCRYPTION_KEYS`). **Stop here**: find the key;
   do not remove the old key. Those users cannot verify until it is found.
5. When the report shows `failed: 0`, remove `MFA_PREVIOUS_ENCRYPTION_KEYS`
   and deploy again. Keep the old key in the backup vault for as long as
   database backups written before the rotation are retained.

If the old key leaked, also consider every TOTP secret leaked together with
any copy of the database: ask the affected users to re-enrol their second
factor (EXTERNAL decision on notification: docs/PRIVACY.md).

## Database role passwords

1. Generate: `openssl rand -hex 32` per role; update the secret store.
2. Re-run the role script in hardened mode as the provider's administrator
   (`APP_ENV=production`, the three `TABLEFLOW_*_PASSWORD` variables set):
   `infrastructure/postgres/init/01-roles.sh`. It sets the passwords and
   checks the roles' attributes again.
3. Roll `worker`, then `api` at once (open pool connections keep working;
   new ones need the new password). `ops` jobs read the owner URL when they
   run.
4. Check `/api/v1/ready` and `tableflow_worker_dependency_up`.

## Revoking sessions

A lost tablet or a suspected stolen session: the user changes their
password (all their other sessions end), or the platform disables the member (A-213: staff is the platform's).
To end every session of a user at once without that (owner role, `ops`
image, with an audit note in the incident log):

```sql
UPDATE user_sessions SET revoked_at = now(), revoked_reason = 'operator'
 WHERE user_id = '<user id>' AND revoked_at IS NULL;
```

Open board connections of that user are dropped the next time the session
is checked.
