# Runbook: deploying a new version

Applies to staging and production alike. Production deploys only a commit
that ran through staging (the same `api`/`worker`/`ops` images **by digest**, a
web image built from the same commit). Images are deployed by digest and never
rebuilt to deploy (DEPLOYMENT.md, A-180 addendum): the digests are in the
`Images` run's summary, "Images to deploy".

## Before

1. CI is green on the commit: `CI` (lint, typecheck, tests, migration drift,
   e2e three ways) and `Images` (build, Trivy scan, boot, smoke).
2. Read the migrations in the release (`packages/database/prisma/migrations`).
   Every migration must work with the version that is still running
   (expand/contract): add columns nullable or with a default, add tables,
   add constraints `NOT VALID` then validate later; never drop or rename
   something the running version uses in the same release.
3. Production: a recent restore drill passed (runbooks/restore.md), and the
   venue owners know the maintenance window if one is needed (none should be).

## Deploy

On the production server (A-217) all of this is one command:
`bash deploy.sh images.env.new` ([DEPLOYMENT.md, section 7](../DEPLOYMENT.md#7-a-new-version-and-the-way-back)).
What it does, and what to do by hand elsewhere:

1. **Migrate** (one-off `ops` job, owner URL, the new `ops` image by digest):
   `ops migrate`. It stops the deployment when it exits non-zero: read its
   JSON report (migration, role or RLS finding) and do not continue.
2. **Roll out** `worker`, then `api`, then `web` (rolling; readiness gates on
   `/api/v1/ready`). Old and new API replicas share Redis and the database:
   orders keep flowing, open boards reconnect and catch up over REST
   (`GET /venues/:id/events?after=`).
3. **Smoke**: `pnpm smoke --api ... --web ... [--production]` (and with
   `SMOKE_EMAIL`/`SMOKE_PASSWORD` for the sign-in check).
4. Watch for 15 minutes: API 5xx rate, order creation failures, outbox age
   (`WORKER_OUTBOX_ALERT_SECONDS` warnings in the worker log), Redis memory.

## Roll back

- On the production server: `bash rollback.sh` (the images of `images.env.previous`).
- Deploy the previous `api`/`worker`/`web` images, by their digests. They run against the new
  schema because migrations are backwards compatible (step 2 above).
- **Never** migrate down and never edit the production database by hand. A
  migration that must be undone is undone by a new, forward migration.
- If a migration itself failed half-way: `ops verify` names it ("started but
  did not finish"). Prisma does not retry a failed migration; resolve it with
  `prisma migrate resolve` only after reading what it did, and write down
  what was done in the incident.

## Afterwards

- Note the deployed commit and time (the audit of a deployment).
- A failed step is an incident: what failed, impact on venues, what was done.
