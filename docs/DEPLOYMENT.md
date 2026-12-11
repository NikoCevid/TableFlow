# Deployment

TableFlow in production, step by step (A-217): for about ten cafés, on one
server, as cheaply as is still reliable. Everything was rehearsed on a local
computer with stand-ins ([Rehearsal](#13-rehearsal)); no account exists yet and
nothing has run against the real services.

Related: [ENVIRONMENT.md](ENVIRONMENT.md) (every variable),
[runbooks/deploy.md](runbooks/deploy.md), [runbooks/restore.md](runbooks/restore.md),
[SECURITY.md](SECURITY.md).

1. [What runs where](#1-what-runs-where)
2. [What you register, and in which order](#2-what-you-register-and-in-which-order)
3. [Supabase](#3-supabase)
4. [The server](#4-the-server)
5. [Settings](#5-settings)
6. [First deployment](#6-first-deployment)
7. [A new version, and the way back](#7-a-new-version-and-the-way-back)
8. [Backups](#8-backups)
9. [Monitoring and alerts](#9-monitoring-and-alerts)
10. [The server is lost: back within 30 minutes](#10-the-server-is-lost-back-within-30-minutes)
11. [Before the first café](#11-before-the-first-café)
12. [Monthly cost](#12-monthly-cost)
13. [Rehearsal](#13-rehearsal)
14. [Images](#14-images)
15. [Staging](#15-staging)

## 1. What runs where

```
   guests, staff                         https://app.<domain>   (one host name)
        |
   ports 80, 443
        |
 +------|------------------- Hetzner Cloud server (EU), Docker Compose ------+
 |   Caddy   certificates by itself; /api/* -> api, the rest -> web          |
 |      |---- web     Next.js                                                |
 |      |---- api     NestJS, Socket.IO ----+                                |
 |      +---- worker  (only /status/worker) +---- Redis (internal network)   |
 |   ops     one-off jobs: migrate, backup, restore                          |
 +-------|----------------------|--------------------|-----------------------+
         |                      |                    |
   Supabase Pro (EU)      Brevo (SMTP)         Sentry (EU)
   PostgreSQL 17,         password and         error reports,
   Storage (private)      invitation mails     without personal data
         |
   every night, encrypted: database and images -> Backblaze B2 (EU)

   outside monitor: asks /ready and /status/worker, writes and texts you
```

- **One host name** for the web app and the API (decides Q-15): one
  certificate, one origin, cookies and WebSocket without cross-origin rules.
- **Only 80 and 443** are open, plus 22 for you. Redis has no port and no way
  out.
- **Images** (menu pictures, QR codes) are private. The API checks who asks
  and serves them itself; the browser keeps them (`private, immutable`). There
  is no public bucket and no CDN (decides Q-13): at ten cafés it would save
  nothing, and a guest's menu would need signed addresses.
- **Redis is not a source of truth.** It can be emptied at any time.
- When Redis is down, guests cannot order but the staff keep the board: Caddy
  does not look at `/ready`, only the monitor does (decides Q-20).

## 2. What you register, and in which order

Use one e-mail address that will outlive any of these companies, a password
manager, and **two-factor sign-in on every account**. Write the marked values
straight into the password manager.

| #   | Where                        | What you do                                                                                                                                                                                                                                                                                                     | What you write down                                                                                                                                   |
| --- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Domain** registrar         | Buy the domain, turn on automatic renewal. DNS is set in step 4 and 5.                                                                                                                                                                                                                                          | the registrar's sign-in                                                                                                                               |
| 2   | **Hetzner** Cloud            | An account and a project `tableflow`. Account checks can take a day. Server: [section 4](#4-the-server).                                                                                                                                                                                                        | the server's IPv4 and IPv6                                                                                                                            |
| 3   | **Supabase**                 | An organisation on the **Pro** plan, a project `tableflow-production`: [section 3](#3-supabase).                                                                                                                                                                                                                | project reference (20 letters), region, database password, pooler host, S3 access key and secret                                                      |
| 4   | **Brevo**                    | The free plan. _Senders & domains_: add the domain and the DNS records it shows (SPF, DKIM, DMARC), wait until it says authenticated. _SMTP & API_: create an SMTP key. Turn **off** open and click tracking: it would rewrite the links in password e-mails. _Security_: authorise the server's two addresses. | SMTP sign-in, SMTP key                                                                                                                                |
| 5   | **Sentry**                   | Choose the **EU** region when you create the organisation (it cannot be changed later). One project, platform Node.js. _Security & Privacy_: turn on "Prevent storing of IP addresses" and the data scrubbers.                                                                                                  | the DSN                                                                                                                                               |
| 6   | **Backblaze** B2             | An account in **EU Central**. A **private** bucket `<name>-tableflow-backup`. Lifecycle rule for the prefix `db/`: hide after 30 days, **delete 30 days after hiding**; no rule for `objects/`. An application key for this bucket only, made with the `b2` command line so that it **cannot delete** (below).  | endpoint, region, bucket, key ID, key                                                                                                                 |
| 7   | **Monitor**, and a heartbeat | [Section 9](#9-monitoring-and-alerts).                                                                                                                                                                                                                                                                          | the heartbeat address                                                                                                                                 |
| 8   | **GitHub**                   | Repository variable `PRODUCTION_ORIGIN` = `https://app.<domain>` (_Settings > Secrets and variables > Actions > Variables_). A classic token with `read:packages` only, for the server.                                                                                                                         | the token                                                                                                                                             |
| 9   | your own computer            | `age-keygen -o tableflow-age.key` ([age](https://age-encryption.org)).                                                                                                                                                                                                                                          | the file **offline, in two places** (a USB stick and the password manager). **Without it no backup can ever be opened.** It never goes to the server. |

The B2 key, with the bucket's name (`b2` from Backblaze, signed in once with
the master key):

```bash
b2 key create --bucket <name>-tableflow-backup tableflow-server listBuckets,listFiles,readFiles,writeFiles
```

Whoever breaks into the server can then read nothing in the backups: they are
encrypted. The key cannot delete, but a key that may write can still **hide** a
file or put another one over it. The old version then stays for the 30 days of
the rule above, and you bring it back with the master key: so never shorten the
second number.

With each of them you accept a data processing agreement (DPA): find it in the
account, accept it, keep a copy. **EXTERNAL VALIDATION REQUIRED**:
[PRIVACY.md](PRIVACY.md).

## 3. Supabase

Nothing the application needs is missing on Supabase: all tests of the API, the
worker and the database pass on Supabase's own PostgreSQL 17 image, with the
application's roles behind a transaction pooler (DATABASE.md).

**When creating the project**

| Setting                          | Value                                                                                              |
| -------------------------------- | -------------------------------------------------------------------------------------------------- |
| Region                           | **Central EU (Frankfurt)**, `eu-central-1`. It cannot be changed later.                            |
| Database password                | generated; into the password manager. It belongs to `postgres`, the administrator, not to the app. |
| Enable **Data API**              | **off**                                                                                            |
| Automatic **RLS** for new tables | **off**: the migrations do it themselves, with their own policies                                  |

**Right after, obligatory**

1. **Data API off** (_Integrations > Data API_), and check that it stays off.
   We never use PostgREST. Should somebody turn it on, its roles have no
   rights on our tables: `provision-roles` takes them away.
2. **SSL enforced** (_Database > Settings > SSL configuration_: "Enforce SSL on
   incoming connections"). Download the certificate there; it becomes
   `certs/supabase-ca.crt` on the server.
3. **Network restrictions** (_Database > Settings_), as soon as the server of
   section 4 has its addresses: allow only its IPv4 (`/32`) and IPv6 (`/64`), and
   your own address while you need it.
4. **Storage**: a bucket `tableflow`, **Public bucket off**, file size limit
   10 MB. _Storage > S3_: turn on the S3 protocol, create an access key. These
   keys open every bucket of the project, so the project holds nothing else.
5. _Connect_: write down the host of the **transaction pooler** (port 6543).

**Three ways in, and who uses which**

| Who                                 | Connection                                         | User                                            |
| ----------------------------------- | -------------------------------------------------- | ----------------------------------------------- |
| api, worker                         | transaction pooler, `<pooler host>:6543`           | `tableflow_app.<ref>`, `tableflow_worker.<ref>` |
| migrations, backup (`ops`)          | direct, `db.<ref>.supabase.co:5432`, **IPv6 only** | `tableflow`                                     |
| the same, from a place without IPv6 | session pooler, `<pooler host>:5432`               | `tableflow.<ref>`                               |

Migrations and `pg_dump` never go through 6543; the configuration refuses it.

**What differs from a PostgreSQL of our own**: there is one database
(`postgres`), and its administrator is not a superuser. Our migrations need no
superuser. `provision-roles.sh` creates the roles `tableflow` (owner, runs the
migrations), `tableflow_app` and `tableflow_worker` (runtime: no ownership, no
BYPASSRLS).

## 4. The server

1. **Create it** in Hetzner Cloud: location **Falkenstein or Nuremberg** (next
   to Frankfurt), image **Ubuntu 24.04**, shared **x86** with **2 vCPU and 4 GB**
   (e.g. CX23, or the next one that is available). **Not CAX (ARM)**: our
   images are built for x86. Networking: IPv4 **and** IPv6. Add your SSH key
   (made with `ssh-keygen -t ed25519`, under a passphrase).
2. **Keep the addresses**: _Primary IPs_ > both addresses > turn **off** "auto
   delete". A new server can then take over the same addresses
   ([section 10](#10-the-server-is-lost-back-within-30-minutes)).
3. **Hetzner firewall**: in only TCP 22, 80, 443 and UDP 443. The server has its
   own as well; this one also holds if something on the server is set wrongly.
4. **DNS** at the registrar: `A` and `AAAA` of `app.<domain>` to the two
   addresses, TTL 300. Do it before the first deployment: the certificate
   needs it.
5. **Prepare it**, from the repository on your computer:

   ```bash
   scp infrastructure/server/setup.sh root@<server>:/root/
   ssh root@<server> bash /root/setup.sh
   ```

   It makes the user `tableflow` (with your key), forbids root and passwords
   over SSH, sets the firewall, fail2ban, automatic security updates (a
   restart at 04:30 if one needs it), Docker, 2 GB of swap and the nightly
   backup. It can be run again.

6. **Before you close that window**, check from a second one:
   `ssh tableflow@<server>` works, `ssh root@<server>` does not.

## 5. Settings

1. Copy the installation to the server, and sign in to the image registry:

   ```bash
   scp -r infrastructure/production/. tableflow@<server>:/opt/tableflow/
   ssh tableflow@<server>
   cd /opt/tableflow
   docker login ghcr.io -u <GitHub user>     # password: the read:packages token
   ```

2. `bash init-settings.sh` asks for the domain, your e-mail and three values of
   Supabase, **generates every password and key**, writes `.env` and
   `env/*.env` (readable only by you) and lists what is still `FILL_ME`.
3. Copy Supabase's certificate to `certs/supabase-ca.crt`.
4. Fill in the rest (`nano env/api.env`, ...). `deploy.sh` refuses to run while
   a `FILL_ME` is left.

Every variable. "Generated" and "fixed" need nothing from you.

| File             | Variable                                                                           | Value                                                                                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.env`           | `TABLEFLOW_DOMAIN`                                                                 | `app.<domain>`                                                                                                                                        |
|                  | `ACME_EMAIL`                                                                       | your e-mail, for warnings about certificates                                                                                                          |
| `images.env`     | `TABLEFLOW_VERSION`, `*_IMAGE`                                                     | copied from the Images run on GitHub, never typed                                                                                                     |
| `env/api.env`    | `DATABASE_URL`                                                                     | generated: role `tableflow_app`, transaction pooler, `sslmode=verify-full`                                                                            |
|                  | `REDIS_URL`, `REDIS_PRIVATE_NETWORK=true`                                          | generated. Without TLS because it never leaves the server; allowed only for a container name and a long password                                      |
|                  | `IP_HASH_SECRET`                                                                   | generated. IP addresses are stored only as a hash with it                                                                                             |
|                  | `IDEMPOTENCY_HASH_SECRET`                                                          | generated. Recognises a repeated order                                                                                                                |
|                  | `MFA_ENCRYPTION_KEY`                                                               | generated. Encrypts the second factors. **A restored database without it has no working second factor**                                               |
|                  | `SMTP_HOST`, `SMTP_PORT`, `SMTP_TLS`                                               | fixed: Brevo, 587, STARTTLS (Hetzner blocks 25 and 465 for new accounts)                                                                              |
|                  | `SMTP_USER`, `SMTP_PASSWORD`                                                       | **you**: Brevo's SMTP sign-in and SMTP key (not the account's password)                                                                               |
|                  | `EMAIL_FROM`                                                                       | **you**: `TableFlow <no-reply@<domain>>`                                                                                                              |
|                  | `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_FORCE_PATH_STYLE=true`                | from your answers; the bucket is `tableflow`                                                                                                          |
|                  | `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`                                         | **you**: Supabase, _Storage > S3_                                                                                                                     |
|                  | `S3_DIRECT_UPLOADS=false`                                                          | fixed: pictures are uploaded through the API, so the storage needs no rules for browsers                                                              |
|                  | `SENTRY_DSN`                                                                       | **you**; empty = no reports                                                                                                                           |
|                  | `APP_ENV=production`, `LOG_LEVEL=info`, `EMAIL_PROVIDER`, `STORAGE_PROVIDER`       | fixed                                                                                                                                                 |
| `env/worker.env` | `WORKER_DATABASE_URL`, `REDIS_URL`                                                 | generated                                                                                                                                             |
|                  | `SENTRY_DSN`                                                                       | **you**: the same one                                                                                                                                 |
| `env/web.env`    | `SENTRY_DSN`                                                                       | **you**: the same one. The web server has no other secret                                                                                             |
|                  | `LEGAL_OPERATOR_NAME`, `_OIB`, `_ADDRESS`, `LEGAL_PRIVACY_EMAIL`                   | **you**: who runs the platform, for `/privatnost` and `/uvjeti`. All four are **required**: without them, or with a wrong OIB, nothing starts (A-219) |
| `env/redis.env`  | `REDIS_PASSWORD`                                                                   | generated                                                                                                                                             |
| `env/ops.env`    | `DATABASE_MIGRATION_URL`                                                           | generated: the owner role, direct connection. In this file only; no running service has it                                                            |
|                  | `BACKUP_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` | **you**: Backblaze                                                                                                                                    |
|                  | `BACKUP_AGE_RECIPIENT`                                                             | **you**: the line `age1...` ("public key") of `tableflow-age.key`                                                                                     |
|                  | `BACKUP_HEARTBEAT_URL`                                                             | **you**: the heartbeat address ([section 9](#9-monitoring-and-alerts))                                                                                |
|                  | `S3_*`                                                                             | the same values as in `env/api.env`                                                                                                                   |

`WEB_ORIGIN` and `TRUST_PROXY_HOPS=1` are set by `compose.yml`.
`MFA_ENFORCEMENT` is on in production by itself. Everything else has a good
default: [ENVIRONMENT.md](ENVIRONMENT.md). To change `ORDER_NOTE_RETENTION_DAYS` or
`GUEST_SESSION_RETENTION_DAYS`, write them in `.env`: the worker that deletes and the
page that tells guests about it then have the same number.

## 6. First deployment

1. **Images**: push to `main`, wait for a green **Images** run, copy the block
   "Images to deploy" from its summary into `/opt/tableflow/images.env`.
2. **Roles**, once: `bash provision-roles.sh`. It asks for the connection string
   of `postgres` (Supabase: _Connect > Direct connection_; add
   `?sslmode=verify-full&sslrootcert=/etc/tableflow/certs/supabase-ca.crt`),
   keeps it nowhere, and sends the passwords only as hashes.
3. **Deploy**: `bash deploy.sh`. It pulls the images by digest, runs the
   migrations as a job of their own (and stops there if they fail), starts the
   services, waits until they are healthy, and asks the public address whether
   the whole chain answers.
4. **Smoke test** from your computer:
   `pnpm smoke --api https://app.<domain> --web https://app.<domain> --production`
5. **The first administrator**:

   ```bash
   docker compose --env-file .env --env-file images.env run --rm ops \
     bootstrap-platform-admin --email <you> --name "<your name>" --print-link
   ```

   Open the link within 60 minutes, set a password and the second factor, keep
   the recovery codes.

6. **A backup and a drill at once**: `bash backup.sh`, then on your own computer
   the [restore drill](runbooks/restore.md#the-drill).
7. **Save the settings**: `bash save-settings.sh` writes one encrypted file. Copy it
   to your computer (`scp`), delete it on the server. Again after every change
   of a setting and after every deployment you want to be able to return to.

## 7. A new version, and the way back

```bash
nano images.env.new          # the block of the new Images run
bash deploy.sh images.env.new
```

In a quiet hour (before the cafés open). The old version serves until the new
one is ready; Caddy holds requests for the few seconds in between, open boards
reconnect by themselves. What can go wrong:

| `deploy.sh` says                   | What it means                                                     | What you do                                      |
| ---------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------ |
| pull failed                        | nothing was changed                                               | check the digest and `docker login`              |
| migration failed                   | the old version still runs                                        | [runbooks/deploy.md](runbooks/deploy.md)         |
| a service did not become healthy   | the new version does not start                                    | `bash rollback.sh`, then read its log            |
| the public address does not answer | it runs, but not from outside (certificate, DNS, Redis, database) | `bash rollback.sh`; if that fails too, section 9 |

**Back to the previous version: `bash rollback.sh`.** The same images as before,
by their digests, in about a minute. The database is never migrated back:
every migration also works with the previous version.

A changed file of `infrastructure/production/` (the release notes say so): copy it
to the server first, then `bash deploy.sh`.

Useful on the server:

```bash
docker compose -p tableflow-production ps
docker compose -p tableflow-production logs --since 15m api
docker stats --no-stream
cat deployments.log
```

## 8. Backups

| What                          | Where                                                                 | How often          | Kept                         |
| ----------------------------- | --------------------------------------------------------------------- | ------------------ | ---------------------------- |
| Database                      | Supabase's own backup                                                 | daily              | 7 days (Pro)                 |
| Database, encrypted `pg_dump` | Backblaze B2, `db/`                                                   | every night, 03:15 | 30 days, then 30 more hidden |
| Images, encrypted             | Backblaze B2, `objects/`. **Supabase's backup does not contain them** | every night        | each one, once               |
| Settings and keys             | your computer (`save-settings.sh`)                                    | after every change | the last few                 |
| The age private key           | offline, two places                                                   | once               | for ever                     |

- **The most that can be lost is one day of orders** (RPO 24 h, decides Q-05 for
  the start). The café's cash register is the record of its turnover;
  TableFlow's history is not. When a day is too much, Supabase's point-in-time
  recovery makes it about two minutes, for roughly 100 USD a month more.
- A dump is encrypted with a public key before it is stored. The server cannot
  open its own backups.
- If the backup does not succeed, nobody calls the heartbeat address, and the
  monitor writes to you.
- A backup nobody has restored is a hope. **The drill, every month**:
  [runbooks/restore.md](runbooks/restore.md).

## 9. Monitoring and alerts

Three things are watched from **outside** the server:

| Monitor         | Address                                 | Expected | How often                        | It tells you                                    |
| --------------- | --------------------------------------- | -------- | -------------------------------- | ----------------------------------------------- |
| the application | `https://app.<domain>/api/v1/ready`     | 200      | 1 to 3 min                       | server, Caddy, API, **database and Redis** work |
| the web app     | `https://app.<domain>/login`            | 200      | 3 to 5 min                       | the pages load, the certificate is valid        |
| the worker      | `https://app.<domain>/status/worker`    | 200      | 3 to 5 min                       | events, clean-up                                |
| **the backup**  | heartbeat: the backup calls the monitor | a call   | every 24 h, plus 2 h of patience | last night's backup is good                     |

(`/api/v1/health` only says that the API runs. Use it to tell apart "the server is
gone" from "the database is gone".)

**Setting it up** with any service that allows commercial use and has a heartbeat
monitor; Better Stack's free plan has both, Healthchecks.io covers the heartbeat:

1. Create the three HTTP monitors from the table. Alarm **after 2 failed checks in
   a row, from 2 places**, so that one lost packet wakes nobody. Turn on the
   warning about an expiring certificate (14 days).
2. Create the heartbeat with a period of one day and a grace of 2 hours. Put its
   address into `BACKUP_HEARTBEAT_URL` in `env/ops.env`, run `bash backup.sh`, and see
   it turn green.
3. **Who is told**: e-mail always. For the first monitor also an **SMS or a phone
   call**: a café is open in the evening, when nobody reads e-mail. SMS usually
   needs a paid plan; the free alternative is the monitor's phone app with
   critical notifications allowed (they ring in silent mode).
4. **Try it**: `docker compose -p tableflow-production stop api`, wait for the message on
   your phone, `docker compose -p tableflow-production start api`. An alarm that was never
   tried does not exist.
5. In Sentry: an alert by e-mail for every new kind of error. In Supabase and
   Hetzner: billing and usage alerts.

**When it rings**

| Not answering                | First look                                                                                                                                                        |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| everything                   | Tell the cafés to take orders as before ([venue-fallback](runbooks/venue-fallback.md)). Hetzner's status and console: is the server on? If it is lost: section 10 |
| `/ready`, but `/login` works | the body of `/api/v1/ready` names it: `postgres` ([postgres-outage](runbooks/postgres-outage.md)) or `redis` ([redis-outage](runbooks/redis-outage.md))           |
| `/status/worker` only        | orders work; the boards refresh every 15 s instead of at once. `docker compose -p tableflow-production logs worker`                                               |
| the backup                   | `journalctl -u tableflow-backup`, then `bash backup.sh`                                                                                                           |

Metrics for Prometheus exist as well (`/metrics`, `infrastructure/observability/`);
one server for ten cafés does not need them.

## 10. The server is lost: back within 30 minutes

The database and the images are at Supabase and are not affected. Have ready:
this repository, the last `tableflow-settings-....tar.age`, the age key, your
SSH key.

| Minute | Step                                                                                                                                                                                                                                                                       |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0      | Tell the cafés to take orders as before. Hetzner console: a restart or the rescue system does not help?                                                                                                                                                                    |
| 3      | Power the old server off and take both **Primary IPs** from it. Create a new server (section 4) **with these two addresses**. DNS, Supabase and Brevo then need no change. (Addresses lost: change DNS, Supabase's network restrictions and Brevo's authorised addresses.) |
| 6      | `ssh-keygen -R <server>` on your computer (the new server has another host key). `setup.sh`, as in section 4.                                                                                                                                                              |
| 14     | Copy `infrastructure/production/.` to `/opt/tableflow`, `docker login ghcr.io`.                                                                                                                                                                                            |
| 16     | On your computer: `age -d -i tableflow-age.key tableflow-settings-....tar.age \| ssh tableflow@<server> tar x -C /opt/tableflow`                                                                                                                                           |
| 17     | `bash deploy.sh`. It pulls the images, finds nothing to migrate, starts everything. Caddy gets a new certificate.                                                                                                                                                          |
| 22     | Smoke test. Tell the cafés. Then `bash backup.sh`, and delete the old server.                                                                                                                                                                                              |

The minutes are an estimate until you have done it once: do it before the first
café (section 11). On the rehearsal computer the part after `setup.sh` took
about two minutes, with the images at hand.

**The database is lost or damaged**: [runbooks/restore.md](runbooks/restore.md).

## 11. Before the first café

- [ ] Two-factor sign-in on every account of section 2; recovery codes offline.
- [ ] The age private key in two places offline; **one of them was used to open a backup**.
- [ ] Supabase: Data API off, SSL enforced, network restrictions on, bucket private, region EU.
- [ ] `ssh root@<server>` is refused; `ssh -o PubkeyAuthentication=no tableflow@<server>` is refused.
- [ ] From outside only 22, 80 and 443 answer (`nmap -Pn app.<domain>`).
- [ ] `pnpm smoke ... --production` is green.
- [ ] A password e-mail arrives in Gmail and Outlook, **not in spam**, and its link starts with `https://app.<domain>/` (tracking is off).
- [ ] A menu picture uploaded and seen on a phone: the first real upload to Supabase Storage.
- [ ] An order from a guest's phone: on the board within a second, accepted, seen by the guest.
- [ ] The monitor rang on your phone when the API was stopped (section 9).
- [ ] The restore drill passed; the backup's heartbeat is green.
- [ ] Deployed a second version, and rolled it back.
- [ ] Section 10 was done once for real, with a watch. The time: \_\_\_\_
- [ ] `save-settings.sh` after the last change; the file is on your computer.
- [ ] Billing alerts at Supabase and Hetzner; a card that does not expire soon.
- [ ] Data processing agreements accepted; the list in [PRIVACY.md](PRIVACY.md) is right.
- [ ] A lawyer finished the texts of `/privatnost` and `/uvjeti` and both contracts ([legal/](legal/README.md)); no field on the pages says "nije upisano", also for the café after scanning its code.
- [ ] The café has its stands and both guides (its workspace, _Materijali_), **printed at 100 %**, and one stand was scanned from paper. Codes for a print shop come from the same page, with no warning of a test address.
- [ ] The café knows what to do without us ([venue-fallback](runbooks/venue-fallback.md)), and whom to call.
- [ ] [PILOT.md](PILOT.md) and [SECURITY-CHECKLIST.md](SECURITY-CHECKLIST.md).

## 12. Monthly cost

Estimated in December 2026, without VAT. **Check every price when you register**:
several of these companies changed prices or plans in 2026.

| Item                | Plan                                          |       About, a month | Note                                                                                                                   |
| ------------------- | --------------------------------------------- | -------------------: | ---------------------------------------------------------------------------------------------------------------------- |
| Supabase            | Pro, smallest compute (covered by its credit) |        25 USD (23 €) | 8 GB database, 100 GB files, daily backup for 7 days. A **second project** in the same organisation costs about 10 USD |
| Hetzner Cloud       | 2 vCPU x86, 4 GB (CX23 or similar), with IPv4 |             6 to 9 € | the cheapest types are sometimes sold out; the next ones cost more                                                     |
| Backblaze B2        | pay per use, the first 10 GB free             |             0 to 1 € | about 7 USD per TB                                                                                                     |
| Brevo               | free                                          |                  0 € | 300 e-mails a day; we send only password and invitation mails                                                          |
| Sentry              | Developer (free)                              |                  0 € | about 5,000 errors a month, one user                                                                                   |
| Monitor             | free, e-mail and app                          |                  0 € | with SMS or calls: roughly 10 to 30 € more                                                                             |
| Domain              | yearly                                        |            about 1 € | 10 to 15 € a year                                                                                                      |
| GitHub (images, CI) | as today                                      |                  0 € | within the free quota; see the usage page                                                                              |
| **Total**           |                                               | **about 30 to 35 €** | with SMS alarms 40 to 65 €                                                                                             |
| Staging             | Supabase Free, server only while it is needed |             0 to 2 € | the server is billed by the hour; delete it afterwards                                                                 |

What would raise it: point-in-time recovery (about 100 USD), Supabase's IPv4
add-on (about 4 USD; not needed, the server has IPv6), a larger server
(double the memory for a few euros).

## 13. Rehearsal

```bash
bash infrastructure/rehearsal/rehearsal.sh
```

It runs the production installation on your computer: the same compose file,
scripts and settings, the images pulled by digest. The outside services are
stand-ins that speak real TLS: Supabase's own PostgreSQL 17 image, PgBouncer in
transaction mode, MinIO for both buckets, Mailpit with STARTTLS and a
password, and a catcher for Sentry and the heartbeat. Nothing leaves the
computer, and everything is removed at the end.

It checks, and fails on the first thing that is not so:

- a deployment with unfilled settings is refused; the first one works;
- the smoke test with `--production`; only Caddy has ports; Redis keeps its
  rules and cannot reach out; each service has only its own secrets;
- no role password in the database's log, no table token in Caddy's log, no
  token, note or address in an error report;
- the password e-mail arrives over STARTTLS;
- a version that cannot be pulled changes nothing; the next one is deployed
  while a probe asks every half second; rollback;
- backup, restore drill, and the loss of the server's settings, the database
  and the images, restored from the encrypted copies.

**Not rehearsed, because it needs the real services**: Supavisor (PgBouncer stood
in for it), Supabase Storage (MinIO did), Brevo's delivery and reputation, a
Let's Encrypt certificate, the server itself at Hetzner and the direct IPv6
connection. Section 11 covers each of them.

## 14. Images

One `Dockerfile`, four targets (`api`, `worker`, `web`, `ops`), on one base image
pinned by digest. Dependabot proposes the next digest weekly; each build takes
Debian's fixes of the day.

**Rule: deploy by digest, never rebuild to deploy.** The server builds nothing.

- `.github/workflows/images.yml` builds, scans (Trivy: no fixable HIGH or
  CRITICAL), boots and smoke-tests all four on every change. On `main` it then
  builds, scans and pushes `api`, `worker`, `ops` and `web-production` to GHCR and
  prints the block for `images.env`. A rebuild would take another day's
  packages and would be another, unscanned image.
- **The web image belongs to one address** (A-160): `NEXT_PUBLIC_API_ORIGIN` is
  compiled into the browser code. CI takes it from the repository variable
  `PRODUCTION_ORIGIN`; without it, no web image is published. A new domain
  needs a new web image.
- Built from the lockfile and packaged by `scripts/package-service.sh`, the same
  script that makes the artifacts the e2e suite runs on.
- They run as an unprivileged user, hold no secret and no `.env`, and stop
  gracefully on `SIGTERM`.
- Every Monday `main` is built and scanned again without pushing. A red run
  means: a fix exists, deploy a new build.

## 15. Staging

A copy of production to try a version on, without personal data:

- **Supabase Free**, a separate project in its own, free organisation. It pauses
  after a week without activity and has no backups; both are fine here. The
  same settings as in section 3.
- **A server only while you need it**: create it, use it, delete it (billed by
  the hour). The same steps as for production, `APP_ENV=staging` in every
  `env/*.env`, its own passwords, its own bucket, its own host name
  (`staging.<domain>`).
- **The same `api`, `worker` and `ops` digests** as production will get. The web
  image is built for the staging address, from the same commit:

  ```bash
  docker buildx build --target web --build-arg NEXT_PUBLIC_API_ORIGIN=https://staging.<domain> \
    --push -t ghcr.io/<owner>/tableflow/web-staging:<commit> .
  ```

Anywhere else (another provider, several servers, managed Redis over TLS) the
images and the settings stay the same; the database roles are then created with
`infrastructure/postgres/init/01-roles.sh`, and several API replicas need
sticky sessions on `/api/v1/realtime/`.
