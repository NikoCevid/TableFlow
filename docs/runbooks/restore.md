# Runbook: backups, restore and the restore drill

Targets (Q-05, **to be confirmed by the owner**): RPO <= 5 minutes (the
provider's point-in-time recovery), RTO <= 1 hour. The drill measures the
real numbers; write them down each time.

## What is backed up where

| Data                                                                      | Where          | Backup                                                                                                |
| ------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------- |
| Everything that matters (venues, menus, orders, history, audit, accounts) | PostgreSQL     | provider PITR (continuous WAL + daily base backups), encrypted, EU, retention >= 7 days               |
| Rate limits, Socket.IO, job queue                                         | Redis          | none needed: not a source of truth, rebuilt from PostgreSQL (outbox)                                  |
| Images                                                                    | object storage | provider versioning/replication (Q-11)                                                                |
| `MFA_ENCRYPTION_KEY`, other secrets                                       | secret store   | **backed up separately**: a database restored without its MFA key leaves every second factor unusable |

## Restore drill (before production, then quarterly)

Two parts. Both run with the `ops` image as the **owner** role.

### 1. Logical drill (any time, minutes)

Proves that a dump of the live database turns back into a working database:

```bash
# RESTORE_TARGET_URL: owner URL (sslmode=verify-full) on a SEPARATE drill instance:
# provision it with the role script in hardened mode, then, on that instance only,
# `ALTER ROLE tableflow CREATEDB` (the live instance's owner has no CREATEDB).
ops restore-drill --copy tableflow_drill_<yyyymmdd>
```

It counts the source's rows, `pg_dump`s, restores into a new database,
verifies migrations, roles, RLS and integrity, compares the counts and drops
the copy (`--keep` keeps it). Exit code 0 and `"ok": true` = passed. The
report has the durations of dump, restore and verify.

### 2. Point-in-time drill (quarterly, the real thing)

1. On the source, take a snapshot of the counts:
   `ops verify --snapshot /work/before.json` (note the time `asOf` in it).
2. In the provider console, restore the instance **to a point after that
   time** into a **new** instance (never over the live one). Note when you
   started.
3. Point an `ops` job at the new instance and run
   `ops verify --compare /work/before.json`. Rows created before `asOf` must
   all be there; tables that delete by design (guest sessions, outbox,
   idempotency keys) may have fewer.
4. Optional, staging: start an `api` against the new instance and run the
   smoke test.
5. Record: time to a usable instance (RTO), the point restored to versus the
   latest committed write (RPO), findings. Delete the new instance.

## Real restore (disaster recovery)

1. Declare an incident. Venues fall back to the old way of working (paper /
   the till) — the operational fallback (phase 13).
2. Restore to a new instance at the latest point (or before the damage).
3. `ops verify` on it. Fix findings before anything else.
4. Point the services at it (DB URLs in the secret store), restart `api` and
   `worker`. Redis may stay as it is or be flushed: the worker republishes
   whatever the outbox still holds and boards catch up over REST.
5. Smoke test, then tell the venues.
6. Keep the old instance until the incident is closed.
