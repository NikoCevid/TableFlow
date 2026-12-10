#!/bin/sh
# Redis of the production server (A-217), started by compose.yml.
#
# The password comes from the environment (env/redis.env) and goes to the
# server in a configuration on stdin: never an argument, never a file.
#
# noeviction:  BullMQ must never lose a job to memory pressure. A full Redis
#              refuses writes instead, and the monitor sees it.
# appendonly:  jobs and rate limits survive a restart. Redis is still NOT a
#              source of truth: everything in it can be rebuilt from PostgreSQL.
set -eu

if [ "${#REDIS_PASSWORD}" -lt 24 ]; then
  echo "REDIS_PASSWORD must be generated and at least 24 characters long" >&2
  exit 1
fi

exec redis-server - <<CONFIG
requirepass ${REDIS_PASSWORD}
bind * -::*
protected-mode yes
dir /data
appendonly yes
appendfsync everysec
maxmemory 192mb
maxmemory-policy noeviction
CONFIG
