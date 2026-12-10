#!/usr/bin/env bash
# Puts a backup of ours into a NEW, EMPTY database (A-217), then the images
# the storage lacks. docs/runbooks/restore.md says when, and what comes before:
#
#   ./restore.sh <age private key file> [latest | db/2026/12/tableflow-...dump.age]
#
# Before: a new Supabase project in env/*.env, then ./provision-roles.sh.
# After:  ./deploy.sh, then delete the private key from this computer.
# It refuses a database that has tables: it can never overwrite the live one.
set -euo pipefail
identity="$(realpath "${1:?usage: restore.sh <age private key file> [latest|key of a dump]}")"
if command -v cygpath > /dev/null; then identity="$(cygpath -m "${identity}")"; fi
from="${2:-latest}"
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
check_settings

ops() {
  dc run --rm --no-TTY --user "$(id -u):$(id -g)" -v "${identity}:/run/age-identity:ro" ops "$@"
}
echo '== Database'
ops restore --from "${from}" --identity-file /run/age-identity
echo '== Images'
ops restore-images --identity-file /run/age-identity
record restored
echo 'Restored and checked. Next: ./deploy.sh'
