#!/usr/bin/env bash
# Deploys the version named in a file of image digests (A-217):
#
#   ./deploy.sh images.env.new     a new version; images.env becomes the
#                                  previous one (rollback.sh goes back to it)
#   ./deploy.sh                    the version of images.env again (first
#                                  deployment, changed settings, new server)
#
# Order: pull everything, migrate (one job, stops here if it fails), then the
# services, then ask the public address whether the whole chain answers.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

new="${1:-}"
if [[ -n "${new}" ]]; then
  [[ -f "${new}" ]] || fail "${new} does not exist"
  if [[ -f images.env ]] && ! cmp -s images.env "${new}"; then
    cp images.env images.env.previous
  fi
  cp "${new}" images.env
fi
check_settings

# Puts the old digests back when nothing has been started with the new ones.
restore_images_env() {
  if [[ -n "${new}" && -f images.env.previous ]]; then
    cp images.env.previous images.env
  fi
}

echo '== Pull'
dc --profile ops pull --quiet || { restore_images_env; fail 'pull failed; nothing was changed'; }

echo '== Migrate'
# The running version keeps serving: migrations are always compatible with it.
dc run --rm ops migrate || {
  restore_images_env
  fail 'migration failed; the running version was not touched (docs/runbooks/deploy.md)'
}

echo '== Start'
if ! dc up -d --remove-orphans --wait --wait-timeout 180; then
  dc ps
  fail 'a service did not become healthy: ./rollback.sh goes back (logs: docker compose -p tableflow-production logs <service>)'
fi

echo '== Check'
check_public || fail 'the public address does not answer as it should: ./rollback.sh goes back'
record deployed
remove_old_images
echo "Deployed $(setting TABLEFLOW_VERSION images.env)."
