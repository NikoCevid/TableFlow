#!/usr/bin/env bash
# Back to the version that ran before the last deployment (A-217): the same
# images, by their digests. The database is NOT migrated back: migrations are
# always compatible with the previous version (docs/runbooks/deploy.md).
# Running it twice returns to the newer version.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

[[ -f images.env.previous ]] || fail 'there is no previous version (images.env.previous)'
cp images.env images.env.swap
mv images.env.previous images.env
mv images.env.swap images.env.previous
check_settings

dc pull --quiet
dc up -d --remove-orphans --wait --wait-timeout 180 || { dc ps; fail 'a service did not become healthy'; }
check_public || fail 'the public address does not answer as it should'
record rolled-back
echo "Running $(setting TABLEFLOW_VERSION images.env) again."
