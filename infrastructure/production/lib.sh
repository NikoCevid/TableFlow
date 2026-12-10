# Shared by the scripts of this directory (A-217). Sourced, not run.
# shellcheck shell=bash

cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
umask 077

fail() {
  printf '%s: %s\n' "$(basename "$0")" "$*" >&2
  exit 1
}

# docker compose with this installation's settings. TABLEFLOW_COMPOSE_EXTRA:
# one more compose file (the local rehearsal uses it; not on a server).
dc() {
  local files=(-f compose.yml)
  [[ -z "${TABLEFLOW_COMPOSE_EXTRA:-}" ]] || files+=(-f "${TABLEFLOW_COMPOSE_EXTRA}")
  docker compose "${files[@]}" --env-file .env --env-file images.env "$@"
}

# The value of NAME in an env file, without running the file.
setting() {
  sed -n "s/^$1=//p" "$2" | tail -n 1
}

check_settings() {
  local file name
  for file in .env images.env env/api.env env/worker.env env/web.env env/ops.env env/redis.env; do
    [[ -f "${file}" ]] || fail "${file} is missing (docs/DEPLOYMENT.md)"
    if grep -nE '^[A-Z0-9_]+=.*(FILL_ME|<[a-z]+>)' "${file}" | cut -d= -f1 >&2; then
      fail "${file}: the lines above still have to be filled in"
    fi
  done
  # The web server does not start without them (A-219): say so before anything stops.
  for name in LEGAL_OPERATOR_NAME LEGAL_OPERATOR_OIB LEGAL_OPERATOR_ADDRESS LEGAL_PRIVACY_EMAIL; do
    [[ -n "$(setting "${name}" env/web.env)" ]] || fail "env/web.env: ${name} is required"
  done
  # Read by the containers' unprivileged users. This certificate is public.
  [[ -s certs/supabase-ca.crt ]] \
    || fail 'certs/supabase-ca.crt is missing (Supabase: Database > Settings > SSL Configuration)'
  chmod 755 certs && chmod 644 certs/supabase-ca.crt Caddyfile redis-start.sh
  # A tag can be moved to another image; a digest cannot.
  for name in API_IMAGE WORKER_IMAGE OPS_IMAGE WEB_IMAGE CADDY_IMAGE REDIS_IMAGE; do
    [[ "$(setting "${name}" images.env)" =~ @sha256:[0-9a-f]{64}$ ]] \
      || fail "images.env: ${name} must be an image by digest (...@sha256:...)"
  done
}

# Waits until the whole chain answers through Caddy, over HTTPS.
check_public() {
  local domain path attempt
  domain="$(setting TABLEFLOW_DOMAIN .env)"
  # shellcheck disable=SC2086 # several options on purpose
  for path in /api/v1/ready /status/worker /login; do
    for attempt in $(seq 1 30); do
      if curl -fsS --max-time 5 ${TABLEFLOW_CURL_OPTIONS:-} "https://${domain}${path}" > /dev/null 2>&1; then
        printf 'ok   https://%s%s\n' "${domain}" "${path}"
        continue 2
      fi
      sleep 2
    done
    printf 'FAIL https://%s%s (after %s attempts)\n' "${domain}" "${path}" "${attempt}" >&2
    return 1
  done
}

# Removes images of older versions: every digest of OUR repositories that is
# neither in images.env nor in images.env.previous (rollback.sh needs that one).
# `docker image prune` cannot do it: it never counts an image with a digest as
# unused, and with --all it would take the `ops` image and the previous version.
remove_old_images() {
  local repositories keep image digest
  repositories="$(sed -n 's/^[A-Z]*_IMAGE=\(.*\)@sha256:.*/\1/p' images.env | sed 's/:[^:/]*$//' | sort -u)"
  keep="$({ cat images.env images.env.previous 2>/dev/null || true; } | grep -oE 'sha256:[0-9a-f]{64}' | sort -u)"
  docker image ls --digests --format '{{.Repository}} {{.Digest}}' | sort -u \
    | while read -r image digest; do
      [[ "${digest}" == sha256:* ]] || continue
      grep -qxF "${image}" <<< "${repositories}" || continue
      grep -qxF "${digest}" <<< "${keep}" && continue
      docker image rm "${image}@${digest}" > /dev/null 2>&1 || true
    done
}

record() {
  printf '%s %s %s\n' "$(date -Is)" "$1" "$(setting TABLEFLOW_VERSION images.env)" >> deployments.log
}
