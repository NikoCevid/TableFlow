#!/usr/bin/env bash
# Creates the three TableFlow cluster roles and the development database.
#
#   tableflow         owner role: runs migrations, seed and tests. NOT a superuser.
#   tableflow_app     runtime role of the API. Not an owner, NOSUPERUSER,
#                     NOBYPASSRLS; subject to Row Level Security.
#   tableflow_worker  role of the background worker. Has NO table privileges at
#                     all: it may only execute the worker_* functions the
#                     migrations grant it (outbox relay, escalation, cleanup).
#
# Roles are infrastructure, never created by migrations (docs/DATABASE.md).
# Runs automatically from /docker-entrypoint-initdb.d on first container start
# and can be re-run manually (idempotent): `pnpm roles:create`.
#
# Connection: standard libpq variables (PGHOST, PGPORT, PGUSER, PGPASSWORD).
# The connecting role must be allowed to CREATE ROLE and CREATE DATABASE.
#
# The default passwords below are DEVELOPMENT ONLY, and packages/config rejects
# them outside development/test.
#
# Staging/production on a managed PostgreSQL (docs/DEPLOYMENT.md): run it once
# as the provider's administrator with APP_ENV=staging|production and the three
# passwords set (generated, from the secret store). Then the defaults are
# refused, the owner role gets NO CREATEDB, and only the three roles may
# connect to the database. Works without a superuser: the administrator needs
# CREATEROLE and CREATEDB (every managed PostgreSQL grants both).

# The body runs in a subshell: the official postgres image SOURCES this file
# when it is not executable (e.g. bind-mounted from Windows), and shell options
# set here must not leak into the image's entrypoint.
(
set -euo pipefail

HARDENED=false
case "${APP_ENV:-development}" in
  staging | production) HARDENED=true ;;
esac
if [[ "${HARDENED}" == true ]]; then
  for variable in TABLEFLOW_OWNER_PASSWORD TABLEFLOW_APP_PASSWORD TABLEFLOW_WORKER_PASSWORD; do
    value="${!variable:-}"
    if [[ ${#value} -lt 24 ]]; then
      echo "${variable} must be set to a generated password of at least 24 characters when APP_ENV=${APP_ENV}" >&2
      exit 1
    fi
  done
fi

OWNER_PASSWORD="${TABLEFLOW_OWNER_PASSWORD:-tableflow}"
APP_PASSWORD="${TABLEFLOW_APP_PASSWORD:-tableflow_app}"
WORKER_PASSWORD="${TABLEFLOW_WORKER_PASSWORD:-tableflow_worker}"
DATABASE_NAME="${TABLEFLOW_DATABASE:-tableflow}"
# CREATEDB is for per-suite test databases and the Prisma shadow database:
# development and CI only.
OWNER_CREATEDB=CREATEDB
[[ "${HARDENED}" == true ]] && OWNER_CREATEDB=NOCREATEDB

# Passwords travel to psql through its environment (\getenv below), never as
# arguments: arguments are visible to every user of the machine (ps, /proc).
export TF_OWNER_PASSWORD="${OWNER_PASSWORD}" TF_APP_PASSWORD="${APP_PASSWORD}" \
  TF_WORKER_PASSWORD="${WORKER_PASSWORD}"

psql --no-psqlrc -v ON_ERROR_STOP=1 \
  --username "${POSTGRES_USER:-${PGUSER:-postgres}}" --dbname postgres \
  -v database_name="${DATABASE_NAME}" \
  -v owner_createdb="${OWNER_CREATEDB}" \
  -v hardened="${HARDENED}" <<'SQL'
\getenv owner_password TF_OWNER_PASSWORD
\getenv app_password TF_APP_PASSWORD
\getenv worker_password TF_WORKER_PASSWORD
-- Owner: migrations, seed, tests. CREATEDB is needed for per-suite test databases
-- and the Prisma shadow database. Grant it only in development/CI.
SELECT format(
  'CREATE ROLE tableflow LOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS %s PASSWORD %L',
  :'owner_createdb', :'owner_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tableflow') \gexec

-- Runtime: least privilege. Table privileges are granted by the migrations.
SELECT format(
  'CREATE ROLE tableflow_app LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS NOINHERIT PASSWORD %L',
  :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tableflow_app') \gexec

-- Worker: executes the worker_* functions and nothing else (granted by migrations).
SELECT format(
  'CREATE ROLE tableflow_worker LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS NOINHERIT PASSWORD %L',
  :'worker_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tableflow_worker') \gexec

-- Re-assert attributes on every run so a hand-edited role cannot drift.
-- SUPERUSER and BYPASSRLS can only be changed by a superuser; a managed
-- administrator cannot have granted them either, so there they are checked.
SELECT format('ALTER ROLE %I NOSUPERUSER NOBYPASSRLS', name)
  FROM unnest(ARRAY['tableflow', 'tableflow_app', 'tableflow_worker']) AS name
 WHERE (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) \gexec
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles
              WHERE rolname IN ('tableflow', 'tableflow_app', 'tableflow_worker')
                AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'a TableFlow role has SUPERUSER or BYPASSRLS: remove it as a superuser';
  END IF;
END
$$;
SELECT format('ALTER ROLE tableflow NOCREATEROLE %s LOGIN', :'owner_createdb') \gexec
ALTER ROLE tableflow_app NOCREATEROLE NOCREATEDB NOINHERIT LOGIN;
ALTER ROLE tableflow_worker NOCREATEROLE NOCREATEDB NOINHERIT LOGIN;

-- Hardened: a re-run also sets the (rotated) passwords from the secret store.
SELECT format('ALTER ROLE %I PASSWORD %L', name, password)
  FROM (VALUES ('tableflow', :'owner_password'), ('tableflow_app', :'app_password'),
               ('tableflow_worker', :'worker_password')) AS r(name, password)
 WHERE :'hardened' = 'true' \gexec

-- A non-superuser administrator (managed PostgreSQL) must be able to SET ROLE
-- tableflow to create a database owned by it (PostgreSQL 16 rule).
SELECT 'GRANT tableflow TO CURRENT_USER'
 WHERE NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
   AND NOT pg_has_role(current_user, 'tableflow', 'SET') \gexec

SELECT format('CREATE DATABASE %I OWNER tableflow', :'database_name')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'database_name') \gexec

-- Hardened: only the three TableFlow roles may connect to the database.
SELECT format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', :'database_name')
 WHERE :'hardened' = 'true' \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO tableflow, tableflow_app, tableflow_worker', :'database_name')
 WHERE :'hardened' = 'true' \gexec
SQL

echo "tableflow roles ready (database: ${DATABASE_NAME}, hardened: ${HARDENED})"
)
