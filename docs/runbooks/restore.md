# Runbook: backups, restore and the restore drill

What we can promise (Q-05, decided for the start in A-217): at most **one day**
of orders is lost (RPO 24 h), and the service is back within **an hour** after
the loss of the database, 30 minutes after the loss of the server
([DEPLOYMENT.md, section 10](../DEPLOYMENT.md#10-the-server-is-lost-back-within-30-minutes)).

## What is backed up where

| Data                                                                      | Lives in         | Backup                                                                                                                                               |
| ------------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Everything that matters (venues, menus, orders, history, audit, accounts) | Supabase         | 1. Supabase's own, daily, 7 days. 2. Ours: every night at 03:15, encrypted, at another company (Backblaze), 30 days, then 30 more as hidden versions |
| Images (menu pictures, QR codes)                                          | Supabase Storage | ours only, each once, encrypted, under `objects/`. A lost QR picture cannot be drawn again: the code would be rotated and printed anew               |
| `MFA_ENCRYPTION_KEY` and all other settings                               | the server       | `save-settings.sh`, encrypted, on your computer. A database without its MFA key has no usable second factor                                          |
| The age private key                                                       | offline          | two places. **Without it none of our backups can be opened**                                                                                         |
| Rate limits, Socket.IO, job queue                                         | Redis            | none needed: rebuilt from PostgreSQL (outbox)                                                                                                        |

## The drill

Before the first café, then **every month**, and after a change of the key or
of the bucket. On your own computer (Docker; on Windows in Git Bash), in a copy
of `infrastructure/production/` with the server's `env/ops.env` and
`images.env` (both are in the settings file):

```bash
docker login ghcr.io
bash restore-drill.sh ~/offline/tableflow-age.key          # the newest backup
bash restore-drill.sh ~/offline/tableflow-age.key db/2026/12/tableflow-20261211T021500Z.dump.age
```

It takes the dump from Backblaze, decrypts it, restores it into a throwaway
PostgreSQL 17 on this computer, then checks the migrations, the roles, row
level security, the integrity and the row counts against those taken before
the dump, and that the runtime roles can do what they may and nothing else.
Everything is removed at the end. It never speaks to the live database. The
copy holds personal data while it runs: do it on an encrypted disk.

"Drill passed" = passed. Write the date and the seconds here:

| Date | Backup of | Seconds | By  |
| ---- | --------- | ------- | --- |
|      |           |         |     |

## Real restore

First: tell the cafés to take orders as before ([venue-fallback](venue-fallback.md)),
and write down the time. **Never restore over the live database.** Keep the damaged
project until the incident is closed.

### A. Supabase works, the data is damaged (a wrong deletion, a bad script)

1. Which is newer and still good: Supabase's backup of the day or ours? Ours is
   made at 03:15.
2. Prefer **B** into a new project: the damaged one stays as evidence, and the
   orders since the backup can still be read from it.
3. In a hurry, and only if nothing in the damaged project is worth keeping:
   _Database > Backups > Restore_ in Supabase (it replaces the project's
   database; the project is offline meanwhile). Afterwards **run
   `bash provision-roles.sh`**: a Supabase backup does not contain the passwords
   of our roles. Then `bash deploy.sh`.

### B. Into a new project (also when Supabase or the account is gone)

1. A new project: [DEPLOYMENT.md, section 3](../DEPLOYMENT.md#3-supabase), with
   the bucket `tableflow` and an S3 key. (Any other PostgreSQL 17 and S3 storage
   in the EU work as well.)
2. On the server, put the new project reference, the pooler host, the
   certificate and the S3 key into `env/api.env`, `env/worker.env`, `env/ops.env`.
   **Keep `MFA_ENCRYPTION_KEY` and the two hash secrets as they are.**
3. Stop the application, so that nobody writes into the old database:
   `docker compose -p tableflow-production stop api worker`.
4. Copy the age key to the server for the length of the restore, then:

   ```bash
   bash provision-roles.sh
   bash restore.sh /home/tableflow/tableflow-age.key      # or with the key of an older dump
   shred -u /home/tableflow/tableflow-age.key
   bash deploy.sh
   ```

   `restore.sh` refuses a database that has tables, checks the result like the
   drill, and then puts back the images the new bucket lacks.

5. Smoke test, sign in, look at the last orders of one café. Tell the cafés.
6. `bash backup.sh`, `bash save-settings.sh`.

Redis needs nothing: the worker publishes what the outbox still holds, boards
catch up over REST.

## The same without our scripts

A backup is an ordinary `pg_dump` in custom format, of the schema `public`, inside
an `age` file. After the three roles exist, as the role `tableflow`:

```bash
age -d -i tableflow-age.key -o dump file.dump.age
pg_restore --list dump | grep ' tableflow$' > list     # not the provider's own entries
pg_restore --no-owner --exit-on-error --single-transaction --use-list=list --dbname=... dump
```

(Supabase's default privileges are in the dump as well. Our role may not create
them, and without the list the whole restore fails.)

`ops restore-drill --copy <name>` (the older drill: dump and restore from one
server to another with the owner's URL, `RESTORE_TARGET_URL`) still exists for
a server of our own; from Supabase it fails on the provider's entries below.
