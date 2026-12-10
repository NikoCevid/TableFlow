#!/usr/bin/env bash
# Writes the settings files of a new server from their examples (A-217):
# .env and env/*.env, mode 600, with every password and key generated here.
# What only you can know (keys of Brevo, the storage, ...) stays FILL_ME;
# deploy.sh refuses to run while one is left. Never overwrites a file.
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"

for file in .env env/api.env env/worker.env env/web.env env/redis.env env/ops.env; do
  [[ ! -e "${file}" ]] || fail "${file} exists already: nothing was written"
done

ask() { # question, variable, pattern
  local value
  if [[ -n "${!2:-}" ]]; then value="${!2}"; else read -rp "$1: " value; fi
  [[ "${value}" =~ ^$3$ ]] || fail "\"${value}\" does not look right"
  printf -v "$2" '%s' "${value}"
}
ask 'Domain of the application (app.example.hr)' TABLEFLOW_DOMAIN '[a-z0-9.-]+\.[a-z]+'
ask 'Your e-mail, for certificate warnings' ACME_EMAIL '[^ @]+@[^ @]+\.[a-z]+'
ask 'Supabase project reference (20 letters)' SUPABASE_REF '[a-z0-9]{20}'
ask 'Supabase region (eu-central-1)' SUPABASE_REGION 'eu-[a-z]+-[0-9]'
ask 'Host of the Supabase pooler (aws-1-eu-central-1.pooler.supabase.com)' \
  SUPABASE_POOLER_HOST '[a-z0-9.-]+\.pooler\.supabase\.com'

# Hexadecimal: safe inside a URL.
declare -A value=(
  [GENERATED_APP_PASSWORD]="$(openssl rand -hex 32)"
  [GENERATED_WORKER_PASSWORD]="$(openssl rand -hex 32)"
  [GENERATED_OWNER_PASSWORD]="$(openssl rand -hex 32)"
  [GENERATED_REDIS_PASSWORD]="$(openssl rand -hex 32)"
  [GENERATED_IP_HASH_SECRET]="$(openssl rand -hex 32)"
  [GENERATED_IDEMPOTENCY_SECRET]="$(openssl rand -hex 32)"
  [GENERATED_MFA_KEY]="$(openssl rand -base64 32)"
  [SUPABASE_REF]="${SUPABASE_REF}"
  [SUPABASE_REGION]="${SUPABASE_REGION}"
  [SUPABASE_POOLER_HOST]="${SUPABASE_POOLER_HOST}"
)

write() { # target
  local text name
  text="$(cat "$1.example")"
  for name in "${!value[@]}"; do text="${text//${name}/${value[${name}]}}"; done
  printf '%s\n' "${text}" > "$1"
  chmod 600 "$1"
}
for file in env/api.env env/worker.env env/web.env env/redis.env env/ops.env; do
  write "${file}"
done
printf 'TABLEFLOW_DOMAIN=%s\nACME_EMAIL=%s\n' "${TABLEFLOW_DOMAIN}" "${ACME_EMAIL}" > .env
# Read by the containers' unprivileged user: public certificates only.
mkdir -p certs && chmod 755 certs

echo 'Written. Still to fill in:'
grep -n 'FILL_ME' .env env/*.env | cut -d= -f1
echo 'Then: the CA certificate of Supabase as certs/supabase-ca.crt, and images.env.'
