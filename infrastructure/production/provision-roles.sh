#!/usr/bin/env bash
# Creates the three database roles on Supabase, or sets their passwords again
# (A-217). Once per project, after a password change, and after Supabase
# restored a backup (a backup does not carry the passwords of these roles).
#
# The passwords are the ones in env/api.env, env/worker.env and env/ops.env.
# The administrator's (`postgres`) URL is asked for and kept nowhere.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
check_settings

if [[ -z "${DATABASE_ADMIN_URL:-}" ]]; then
  echo 'Connection string of the user "postgres" (Supabase: Connect > Direct connection), with its'
  echo 'password, ending in ?sslmode=verify-full&sslrootcert=/etc/tableflow/certs/supabase-ca.crt'
  read -rsp 'URL (not shown): ' DATABASE_ADMIN_URL
  echo
fi
export DATABASE_ADMIN_URL
DATABASE_URL="$(setting DATABASE_URL env/api.env)"
WORKER_DATABASE_URL="$(setting WORKER_DATABASE_URL env/worker.env)"
export DATABASE_URL WORKER_DATABASE_URL

# -e NAME without a value: taken from this environment, not visible in `ps`.
dc run --rm -e DATABASE_ADMIN_URL -e DATABASE_URL -e WORKER_DATABASE_URL ops provision-roles
