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
# The default passwords below are DEVELOPMENT ONLY. Staging/production roles are
# provisioned by the hosting platform with generated secrets, and
# packages/config rejects these defaults outside development/test.

# The body runs in a subshell: the official postgres image SOURCES this file
# when it is not executable (e.g. bind-mounted from Windows), and shell options
# set here must not leak into the image's entrypoint.
(
set -euo pipefail

OWNER_PASSWORD="${TABLEFLOW_OWNER_PASSWORD:-tableflow}"
APP_PASSWORD="${TABLEFLOW_APP_PASSWORD:-tableflow_app}"
WORKER_PASSWORD="${TABLEFLOW_WORKER_PASSWORD:-tableflow_worker}"
DATABASE_NAME="${TABLEFLOW_DATABASE:-tableflow}"

psql --no-psqlrc -v ON_ERROR_STOP=1 \
  --username "${POSTGRES_USER:-${PGUSER:-postgres}}" --dbname postgres \
  -v owner_password="${OWNER_PASSWORD}" \
  -v app_password="${APP_PASSWORD}" \
  -v worker_password="${WORKER_PASSWORD}" \
  -v database_name="${DATABASE_NAME}" <<'SQL'
-- Owner: migrations, seed, tests. CREATEDB is needed for per-suite test databases
-- and the Prisma shadow database. Grant it only in development/CI.
SELECT format(
  'CREATE ROLE tableflow LOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS CREATEDB PASSWORD %L',
  :'owner_password')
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
ALTER ROLE tableflow NOSUPERUSER NOCREATEROLE NOBYPASSRLS CREATEDB LOGIN;
ALTER ROLE tableflow_app NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS NOINHERIT LOGIN;
ALTER ROLE tableflow_worker NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS NOINHERIT LOGIN;

SELECT format('CREATE DATABASE %I OWNER tableflow', :'database_name')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'database_name') \gexec
SQL

echo "tableflow roles ready (database: ${DATABASE_NAME})"
)
