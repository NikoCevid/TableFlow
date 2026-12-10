#!/usr/bin/env bash
# One encrypted file with everything a NEW server needs (A-217): .env, env/,
# images.env and the CA certificate. Run it after every change of the settings
# and copy the file to your own computer: with it, a lost server is replaced
# in minutes (docs/DEPLOYMENT.md, "The server is lost"). Only the age private
# key opens it, the same one that opens the backups:
#
#   age -d -i age.key tableflow-settings-....tar.age | tar x -C /opt/tableflow
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
check_settings

recipient="$(setting BACKUP_AGE_RECIPIENT env/ops.env)"
[[ "${recipient}" == age1* ]] || fail 'env/ops.env: BACKUP_AGE_RECIPIENT is not set'
file="tableflow-settings-$(date +%Y%m%d-%H%M%S).tar.age"
files=(.env images.env env/api.env env/worker.env env/web.env env/ops.env env/redis.env certs/supabase-ca.crt)
[[ ! -f images.env.previous ]] || files+=(images.env.previous)
tar c "${files[@]}" \
  | docker run --rm --interactive --entrypoint age "$(setting OPS_IMAGE images.env)" \
    --encrypt -r "${recipient}" > "${file}"
[[ "$(head -c 21 "${file}")" == age-encryption.org/v1 ]] || fail "${file} was not encrypted"
echo "Written: ${PWD}/${file}. Copy it to your own computer, then delete it here."
