#!/usr/bin/env bash
# Proves that the backups can be restored (A-217): takes the newest one from
# the backup bucket, decrypts it, restores it into a throwaway PostgreSQL 17
# on THIS computer, checks it, and removes everything again. Every month, and
# before the first venue. It never connects to the live database.
#
#   ./restore-drill.sh <age private key file> [latest | db/...dump.age]
#
# Run it where the private key is (your own computer with Docker), not on the
# server. Needs env/ops.env (the BACKUP_* lines) and images.env (OPS_IMAGE).
set -euo pipefail
# Git Bash on Windows would rewrite the container paths below.
export MSYS_NO_PATHCONV=1
identity="$(realpath "${1:?usage: restore-drill.sh <age private key file> [latest|key of a dump]}")"
# docker.exe wants C:/..., not /c/...
if command -v cygpath > /dev/null; then identity="$(cygpath -m "${identity}")"; fi
from="${2:-latest}"
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
[[ -f env/ops.env && -f images.env ]] || fail 'env/ops.env and images.env are needed'

POSTGRES_IMAGE=postgres:17.12-alpine
name="tableflow-drill-$$"
started="${SECONDS}"
random() { openssl rand -hex 32; }
admin_password="$(random)" owner_password="$(random)" app_password="$(random)"
worker_password="$(random)"

# In this directory: docker.exe cannot see the /tmp of Git Bash.
settings="$(mktemp .drill.XXXXXX)"
cleanup() {
  docker rm --force --volumes "${name}" > /dev/null 2>&1 || true
  docker network rm "${name}" > /dev/null 2>&1 || true
  rm -f "${settings}"
}
trap cleanup EXIT

# Only what reads the bucket. `development`: this database is on this computer
# and has no TLS; the bucket is still spoken to over https.
grep -E '^BACKUP_(S3_|AGE_)' env/ops.env > "${settings}"
cat >> "${settings}" <<SETTINGS
APP_ENV=development
DATABASE_MIGRATION_URL=postgresql://tableflow:${owner_password}@${name}:5432/postgres
DATABASE_ADMIN_URL=postgresql://postgres:${admin_password}@${name}:5432/postgres
DATABASE_URL=postgresql://tableflow_app:${app_password}@${name}:5432/postgres
WORKER_DATABASE_URL=postgresql://tableflow_worker:${worker_password}@${name}:5432/postgres
SETTINGS

echo '== Throwaway PostgreSQL 17'
docker network create "${name}" > /dev/null
POSTGRES_PASSWORD="${admin_password}" docker run --detach --name "${name}" --network "${name}" \
  --env POSTGRES_PASSWORD "${POSTGRES_IMAGE}" > /dev/null
for _ in $(seq 1 60); do
  # Over TCP: the image's first, temporary server listens on the socket only.
  if docker exec "${name}" pg_isready --quiet --host 127.0.0.1; then break; fi
  sleep 1
done

# shellcheck disable=SC2086 # several options on purpose (the rehearsal uses it)
ops() {
  docker run --rm --network "${name}" --env-file "${settings}" --user "$(id -u):$(id -g)" \
    --volume "${identity}:/run/age-identity:ro" ${TABLEFLOW_DRILL_OPTIONS:-} \
    "$(setting OPS_IMAGE images.env)" "$@"
}
echo '== Roles'
ops provision-roles
echo '== Restore and check'
ops restore --from "${from}" --identity-file /run/age-identity

echo '== Rights of the runtime roles on the copy'
as() { # role, password, SQL
  PGPASSWORD="$2" docker exec --env PGPASSWORD "${name}" \
    psql --no-psqlrc --tuples-only --no-align --host 127.0.0.1 --username "$1" --dbname postgres \
    --command "$3" 2>&1 || true
}
# The API's role may read the table, and row level security shows it nothing
# without a venue; the worker's role may read no table at all.
orders="$(as tableflow_app "${app_password}" 'SELECT count(*) FROM orders')"
[[ "${orders}" == 0 ]] || fail "tableflow_app: expected 0 visible orders, got: ${orders}"
worker="$(as tableflow_worker "${worker_password}" 'SELECT count(*) FROM orders')"
[[ "${worker}" == *'permission denied'* ]] || fail "tableflow_worker can read orders: ${worker}"

echo "Drill passed in $((SECONDS - started)) s. Write it down: docs/runbooks/restore.md."
