#!/usr/bin/env bash
# The nightly backup (A-217): database and images, encrypted, to the backup
# bucket. Started by the timer tableflow-backup (infrastructure/server/setup.sh);
# may be run by hand at any time. Reports success to BACKUP_HEARTBEAT_URL; the
# monitor raises the alarm when that does not come.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

dc run --rm --no-TTY ops backup
