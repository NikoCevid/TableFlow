#!/usr/bin/env bash
# The whole production installation on this computer (A-217): the same compose
# file, scripts and settings as on the server, with stand-ins for Supabase,
# Brevo, Sentry and the storages (compose.yml here). Nothing leaves this
# computer, nothing is registered, and everything is removed at the end.
#
#   bash infrastructure/rehearsal/rehearsal.sh          builds the images first
#   TAG=a217 bash infrastructure/rehearsal/rehearsal.sh  uses tableflow-*:a217
#
#   KEEP=true   leaves it running: https://app.tableflow.test on 127.0.0.1
#   REHEARSAL_HTTP_PORT / REHEARSAL_HTTPS_PORT   when 80 or 443 is taken
#
# It rehearses: first deployment, smoke test, e-mail, error reports, a failed
# and a second deployment, rollback, backup, restore drill, and the loss of
# the database AND the images, restored into an empty Supabase.
set -euo pipefail
# Git Bash on Windows rewrites container paths, in arguments and environment.
export MSYS_NO_PATHCONV=1 MSYS2_ENV_CONV_EXCL='*'

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# -W (Git Bash): C:/..., which docker.exe understands.
root="$(cd "${here}/../.." && { pwd -W 2> /dev/null || pwd; })"
domain=app.tableflow.test
export COMPOSE_PROJECT_NAME=tableflow-rehearsal
export TABLEFLOW_COMPOSE_EXTRA=compose.rehearsal.yml
export TABLEFLOW_CURL_OPTIONS="--insecure --connect-to ${domain}:443:127.0.0.1:${REHEARSAL_HTTPS_PORT:-443}"
registry=tableflow-rehearsal-registry
work="$(mktemp -d "${root}/.artifacts/rehearsal.XXXXXX" 2>/dev/null \
  || { mkdir -p "${root}/.artifacts" && mktemp -d "${root}/.artifacts/rehearsal.XXXXXX"; })"
started="${SECONDS}"

say() { printf '\n######## %s (%s s)\n' "$*" "$((SECONDS - started))"; }
die() { printf 'REHEARSAL FAILED: %s\n' "$*" >&2; exit 1; }
ok() { printf 'ok   %s\n' "$*"; }
# grep over ALL of its input: `| grep -q` stops reading at the first match, and
# with pipefail the broken pipe then looks like "not found" (SC2337).
has() {
  local text
  text="$(cat)"
  grep "$@" <<< "${text}"
}
dc() {
  docker compose -f "${work}/compose.yml" -f "${work}/compose.rehearsal.yml" \
    --env-file "${work}/.env" --env-file "${work}/images.env" "$@"
}
cleanup() {
  local code=$?
  if [[ ${code} -ne 0 && -f "${work}/images.env" ]]; then
    for service in api worker web caddy redis; do
      echo "== ${service}"
      dc logs --no-log-prefix --tail 15 "${service}" 2>&1 || true
    done
  fi
  if [[ "${KEEP:-false}" == true ]]; then
    echo "Kept: ${work}"
    return
  fi
  [[ ! -f "${work}/images.env" ]] || dc --profile ops down --volumes --timeout 5 > /dev/null 2>&1 || true
  docker rm --force --volumes "${registry}" > /dev/null 2>&1 || true
  rm -rf "${work}"
}
trap cleanup EXIT

say 'Images'
tag="${TAG:-rehearsal}"
if [[ -z "${TAG:-}" ]]; then
  for target in api worker ops; do
    docker buildx build --quiet --load --target "${target}" -t "tableflow-${target}:${tag}" "${root}"
  done
  docker buildx build --quiet --load --target web \
    --build-arg "NEXT_PUBLIC_API_ORIGIN=https://${domain}" -t "tableflow-web:${tag}" "${root}"
fi
docker rm --force --volumes "${registry}" > /dev/null 2>&1 || true
docker run --detach --name "${registry}" --publish 127.0.0.1:5217:5000 registry:2 > /dev/null
digest_of() { # target, tag: pushed to the local registry, named by digest
  local name="127.0.0.1:5217/tableflow/$1"
  docker tag "tableflow-$1:${tag}" "${name}:$2"
  docker push --quiet "${name}:$2" > /dev/null
  docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "${name}:$2" \
    | grep -F "${name}@" | head -n 1
}

say 'A server directory, as on the server'
cp -R "${root}/infrastructure/production/." "${work}/"
rm -f "${work}/.env" "${work}/env/"*.env "${work}/images.env"*[!e]
cp "${here}/compose.yml" "${work}/compose.rehearsal.yml"
# The rehearsal's CA instead of Let's Encrypt; the rest of the file as it is.
sed 's/^\tadmin off$/\tadmin off\n\tlocal_certs/' \
  "${root}/infrastructure/production/Caddyfile" > "${work}/Caddyfile"
mkdir -p "${work}/certs" "${work}/standins" "${work}/offline"
cp "${here}/catcher.mjs" "${work}/standins/"
(
  cd "${work}/standins"
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj '/CN=TableFlow rehearsal CA' \
    -keyout ../offline/ca.key -out ../certs/supabase-ca.crt
  openssl req -newkey rsa:2048 -nodes -subj '/CN=tableflow.test' -keyout server.key -out server.csr
  printf 'subjectAltName=%s\n' "$(printf 'DNS:%s.tableflow.test,' db pooler storage smtp catcher | sed 's/,$//')" > san
  openssl x509 -req -in server.csr -CA ../certs/supabase-ca.crt -CAkey ../offline/ca.key \
    -CAcreateserial -days 2 -extfile san -out server.crt
) > /dev/null 2>&1
{
  echo "TABLEFLOW_VERSION=rehearsal-1"
  for target in api worker ops web; do
    printf '%s_IMAGE=%s\n' "${target^^}" "$(digest_of "${target}" v1)"
  done
  grep -E '^(CADDY|REDIS)_IMAGE=' "${work}/images.env.example"
} > "${work}/images.env.new"

cd "${work}"
TABLEFLOW_DOMAIN="${domain}" ACME_EMAIL=ops@tableflow.test SUPABASE_REF=abcdefghijklmnopqrst \
  SUPABASE_REGION=eu-central-1 SUPABASE_POOLER_HOST=aws-1-eu-central-1.pooler.supabase.com \
  bash init-settings.sh > /dev/null
export REHEARSAL_ADMIN_PASSWORD REHEARSAL_STORAGE_SECRET REHEARSAL_SMTP_PASSWORD
REHEARSAL_ADMIN_PASSWORD="admin$(openssl rand -hex 24)"
REHEARSAL_STORAGE_SECRET="$(openssl rand -hex 24)"
REHEARSAL_SMTP_PASSWORD="$(openssl rand -hex 24)"
if (bash deploy.sh images.env.new) > refused.log 2>&1; then die 'deployed with FILL_ME in the settings'; fi
grep -q 'FILL_ME\|filled in' refused.log || die "unexpected: $(cat refused.log)"
ok 'deploy.sh refuses settings that are not filled in'
rm -f images.env

docker run --rm --entrypoint age-keygen "tableflow-ops:${tag}" > offline/age.key 2> /dev/null
fill() { # file, NAME=value ...
  local file="$1" pair
  shift
  for pair in "$@"; do
    grep -q "^${pair%%=*}=" "${file}" || die "${file} has no ${pair%%=*}"
    awk -v name="${pair%%=*}" -v value="${pair#*=}" \
      'index($0, name "=") == 1 { print name "=" value; next } { print }' "${file}" > fill.tmp
    mv fill.tmp "${file}"
  done
}
dsn='https://rehearsalkey@catcher.tableflow.test/1'
s3=(S3_ACCESS_KEY_ID=rehearsal "S3_SECRET_ACCESS_KEY=${REHEARSAL_STORAGE_SECRET}"
  S3_ENDPOINT=https://storage.tableflow.test)
fill env/api.env "${s3[@]}" "SENTRY_DSN=${dsn}" SMTP_HOST=smtp.tableflow.test SMTP_USER=rehearsal \
  "SMTP_PASSWORD=${REHEARSAL_SMTP_PASSWORD}" 'EMAIL_FROM=TableFlow <no-reply@tableflow.test>'
fill env/worker.env "SENTRY_DSN=${dsn}"
fill env/web.env "SENTRY_DSN=${dsn}"
# TEST DATA, nobody's: the rehearsal only (A-219).
fill env/web.env 'LEGAL_OPERATOR_NAME=TEST proba d.o.o.' LEGAL_OPERATOR_OIB=00000000001 \
  'LEGAL_OPERATOR_ADDRESS=Testna ulica 1, Zagreb' LEGAL_PRIVACY_EMAIL=privatnost@tableflow.test
fill env/ops.env "${s3[@]}" BACKUP_S3_ENDPOINT=https://storage.tableflow.test BACKUP_S3_REGION=eu-central-1 \
  BACKUP_S3_BUCKET=tableflow-backup BACKUP_S3_ACCESS_KEY_ID=rehearsal \
  "BACKUP_S3_SECRET_ACCESS_KEY=${REHEARSAL_STORAGE_SECRET}" \
  "BACKUP_AGE_RECIPIENT=$(sed -n 's/^# public key: //p' offline/age.key)" \
  BACKUP_HEARTBEAT_URL=https://catcher.tableflow.test/heartbeat
# Supabase's host names become the stand-ins'; the pooler here knows the plain
# role names (Supavisor takes the project off the user name).
sed -i -e 's/aws-1-eu-central-1\.pooler\.supabase\.com/pooler.tableflow.test/' \
  -e 's/db\.abcdefghijklmnopqrst\.supabase\.co/db.tableflow.test/' \
  -e 's/\.abcdefghijklmnopqrst:/:/' env/*.env
! grep -nE 'supabase\.co|brevo|FILL_ME' env/*.env | grep -v ':#' || die 'a real host name is left'
password_in() { sed -n "s#^$1=postgresql://[^:]*:\([^@]*\)@.*#\1#p" "$2"; }
printf '"tableflow_app" "%s"\n"tableflow_worker" "%s"\n' \
  "$(password_in DATABASE_URL env/api.env)" "$(password_in WORKER_DATABASE_URL env/worker.env)" \
  > standins/userlist.txt
cat > standins/pgbouncer.ini <<'INI'
[databases]
* = host=db.tableflow.test port=5432
[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 6543
auth_type = scram-sha-256
auth_file = /tmp/pgb/userlist.txt
pool_mode = transaction
max_prepared_statements = 0
default_pool_size = 15
max_client_conn = 200
ignore_startup_parameters = extra_float_digits
client_tls_sslmode = require
client_tls_key_file = /tmp/pgb/server.key
client_tls_cert_file = /tmp/pgb/server.crt
server_tls_sslmode = require
INI

standins_up() {
  cp images.env.new images.env
  dc up --detach --wait --wait-timeout 180 db storage smtp catcher pooler > /dev/null 2>&1 \
    || { dc ps; dc logs --tail 20 db pooler storage smtp catcher; die 'the stand-ins did not start'; }
}
provision() {
  DATABASE_ADMIN_URL="postgresql://postgres:${REHEARSAL_ADMIN_PASSWORD}@db.tableflow.test:5432/postgres?sslmode=verify-full&sslrootcert=/etc/tableflow/certs/supabase-ca.crt" \
    bash provision-roles.sh
}
say 'Stand-ins, roles'
standins_up
provision
if dc logs db 2>&1 | has -qF -e "$(password_in DATABASE_URL env/api.env)" -e "$(password_in DATABASE_MIGRATION_URL env/ops.env)"; then
  die 'a role password is in the database log'
fi
ok "no role password in Supabase's statement log"
rm -f images.env

say 'The web server refuses to start without the company data'
web_refuses() { # expected variable, docker options ...
  local expected="$1" status=0
  shift
  timeout 60 docker run --rm --env APP_ENV=production "$@" "tableflow-web:${tag}" > web-refused.log 2>&1 || status=$?
  [[ "${status}" == 1 ]] || die "the web server did not stop by itself (${status}): $(cat web-refused.log)"
  grep -q "${expected}" web-refused.log || die "it does not name ${expected}: $(cat web-refused.log)"
}
web_refuses LEGAL_OPERATOR_OIB
web_refuses LEGAL_OPERATOR_OIB --env 'LEGAL_OPERATOR_NAME=TEST proba d.o.o.' --env LEGAL_OPERATOR_OIB=00000000002 \
  --env 'LEGAL_OPERATOR_ADDRESS=Testna ulica 1, Zagreb' --env LEGAL_PRIVACY_EMAIL=privatnost@tableflow.test
if grep -qE '00000000002|TEST proba|Testna|privatnost@' web-refused.log; then die 'it prints a value'; fi
ok 'missing data and a wrong OIB: named, not printed, not started'
fill env/web.env LEGAL_OPERATOR_NAME=
if (bash deploy.sh images.env.new) > refused.log 2>&1; then die 'deployed without the company name'; fi
grep -q 'LEGAL_OPERATOR_NAME is required' refused.log || die "unexpected: $(cat refused.log)"
rm -f images.env
fill env/web.env 'LEGAL_OPERATOR_NAME=TEST proba d.o.o.'
ok 'deploy.sh refuses before it touches anything'

say 'First deployment'
bash deploy.sh images.env.new
dc cp caddy:/data/caddy/pki/authorities/local/root.crt standins/caddy-root.crt > /dev/null 2>&1

say 'Smoke test, as --production, with certificates checked'
smoke() {
  docker run --rm --network "${COMPOSE_PROJECT_NAME}_edge" \
    --volume "${root}/scripts/smoke.ts:/smoke/smoke.mts:ro" --volume "${work}/standins:/standins:ro" \
    --env NODE_EXTRA_CA_CERTS=/standins/caddy-root.crt --entrypoint node "tableflow-ops:${tag}" \
    /smoke/smoke.mts --api "https://${domain}" --web "https://${domain}" --production
}
smoke

say 'What is reachable, and what runs'
ports="$(docker ps --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME}" \
  --format '{{.Names}} {{.Ports}}' | grep -- '->' || true)"
[[ "$(wc -l <<< "${ports}")" == 1 && "${ports}" == *caddy* ]] || die "published: ${ports}"
ok 'only Caddy has published ports'
redis_says() { dc exec -T redis sh -c "REDISCLI_AUTH=\"\$REDIS_PASSWORD\" redis-cli $1"; }
[[ "$(redis_says 'config get maxmemory-policy')" == *noeviction* ]] || die 'Redis may evict'
[[ "$(redis_says 'config get appendonly')" == *yes* ]] || die 'Redis has no AOF'
[[ "$(dc exec -T redis redis-cli ping 2>&1)" == *NOAUTH* ]] || die 'Redis answers without a password'
if dc exec -T redis sh -c 'wget -q -T 3 -O /dev/null http://catcher.tableflow.test' 2> /dev/null; then
  die 'Redis can reach another network'
fi
ok 'Redis: noeviction, AOF, password, no way out'
if dc exec -T web printenv | has -qE '^(DATABASE|WORKER_DATABASE|S3_|SMTP_|MFA_)'; then die 'the web server has secrets'; fi
if dc exec -T api printenv | has -q '^DATABASE_MIGRATION_URL'; then die "the API has the owner's URL"; fi
ok 'each service has only its own secrets'
# shellcheck disable=SC2046 # one argument per container on purpose
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' $(dc ps --quiet caddy web api worker redis)

say 'E-mail over STARTTLS, with a password'
dc run --rm --no-TTY ops bootstrap-platform-admin --email owner@tableflow.test --name Rehearsal \
  --print-link > bootstrap.log
grep -q "https://${domain}/reset-password#token=" bootstrap.log || die 'no link for the administrator'
curl_app() { # shellcheck disable=SC2086
  curl --silent --show-error --max-time 20 ${TABLEFLOW_CURL_OPTIONS} "$@"
}
curl_app --fail -H "Origin: https://${domain}" -H 'Content-Type: application/json' \
  --data '{"email":"owner@tableflow.test"}' "https://${domain}/api/v1/auth/password/forgot"
mail() { dc exec -T smtp wget -q -O - "http://127.0.0.1:8025/api/v1/$1"; }
for _ in $(seq 1 30); do
  mail messages | has -q owner@tableflow.test && break
  sleep 1
done
mail messages | has -q '"Subject"' || die 'the password e-mail did not arrive'
mail messages | grep -o '"Subject":"[^"]*"' | head -n 1
ok 'the password e-mail arrived'

say 'Error reports'
# As long as the token of a QR code.
token="$(openssl rand -hex 24)"
curl_app --fail -H "Origin: https://${domain}" -H 'Content-Type: application/json' \
  --data "{\"name\":\"TypeError\",\"message\":\"x is undefined at https://${domain}/t/${token}, note: bez oraha\",\"page\":\"/t/[token]\"}" \
  "https://${domain}/api/v1/client-errors"
for _ in $(seq 1 15); do
  dc logs --no-log-prefix catcher | has -q envelope && break
  sleep 1
done
dc logs --no-log-prefix catcher | has -q 'tableflow-web' || die 'the browser error did not arrive'
if dc logs --no-log-prefix catcher | has -qE "${token}|oraha|[^0-9]172\.[0-9]+\.|192\.168"; then die 'a report has private data'; fi
ok 'a browser error arrives through the API, without token, note or address'

say 'The web server is gone for a moment'
dc stop web > /dev/null 2>&1
status="$(curl_app --max-time 40 --output gone.html --write-out '%{http_code}' "https://${domain}/t/${token}")"
[[ "${status}" == 502 || "${status}" == 503 ]] || die "expected 502 or 503, got ${status}"
grep -q 'Stranica trenutno nije dostupna' gone.html || die 'no readable error page'
dc start web > /dev/null 2>&1
if dc logs --no-log-prefix caddy 2>&1 | has -q "${token}"; then die 'a table token is in the log of Caddy'; fi
ok "guests get a readable page (${status}), and Caddy's log has no table token"

say 'A version that cannot be pulled, then one that can'
sed -e 's/rehearsal-1/rehearsal-broken/' \
  -e 's/^\(API_IMAGE=.*@sha256:\).*/\10000000000000000000000000000000000000000000000000000000000000000/' \
  images.env > images.env.broken
if bash deploy.sh images.env.broken > broken.log 2>&1; then die 'a version without an image was deployed'; fi
grep -q '^TABLEFLOW_VERSION=rehearsal-1$' images.env || die 'images.env names a version that does not run'
ok 'a failed pull changes nothing'
# The same programs under another digest: one label more.
for target in api worker web; do
  printf 'FROM tableflow-%s:%s\nLABEL rehearsal=2\n' "${target}" "${tag}" \
    | docker build --quiet --tag "tableflow-${target}:rehearsal-next" - > /dev/null
done
{
  echo 'TABLEFLOW_VERSION=rehearsal-2'
  for target in api worker web; do
    docker tag "tableflow-${target}:rehearsal-next" "127.0.0.1:5217/tableflow/${target}:v2"
    docker push --quiet "127.0.0.1:5217/tableflow/${target}:v2" > /dev/null
    printf '%s_IMAGE=%s\n' "${target^^}" "$(docker image inspect \
      --format '{{range .RepoDigests}}{{println .}}{{end}}' "127.0.0.1:5217/tableflow/${target}:v2" \
      | grep -F "127.0.0.1:5217/tableflow/${target}@" | head -n 1)"
  done
  grep -E '^(OPS|CADDY|REDIS)_IMAGE=' images.env
} > images.env.v2
# One request every half second while the version changes.
(
  while [[ ! -f stop-probe ]]; do
    # Not --output /dev/null: curl.exe does not know it here (MSYS_NO_PATHCONV).
    { curl_app --write-out '\n%{http_code}\n' "https://${domain}/api/v1/ready" 2> /dev/null || echo 000; } | tail -n 1
    sleep 0.5
  done
) > probe.log &
probe=$!
bash deploy.sh images.env.v2
touch stop-probe
wait "${probe}"
echo "requests during the deployment: $(sort probe.log | uniq -c | tr '\n' ' ')"
running="$(docker inspect --format '{{.Config.Image}}' "$(dc ps --quiet api)")"
[[ "${running}" == "$(sed -n 's/^API_IMAGE=//p' images.env.v2)" ]] || die 'the new version does not run'

say 'Rollback'
bash rollback.sh
running="$(docker inspect --format '{{.Config.Image}}' "$(dc ps --quiet api)")"
[[ "${running}" == "$(sed -n 's/^API_IMAGE=//p' images.env.new)" ]] || die 'the old version does not run'
cat deployments.log

say 'Backup'
mc() { dc exec -T storage sh -c "mc --insecure alias set local https://127.0.0.1 rehearsal \"\$MINIO_ROOT_PASSWORD\" > /dev/null && $1"; }
image_key=venues/rehearsal/media/picture.webp
mc "echo a-picture > /tmp/picture && mc --insecure cp --quiet /tmp/picture local/tableflow/${image_key}" > /dev/null
bash backup.sh
mc 'mc --insecure ls --recursive local/tableflow-backup' | tee backup.list
if ! grep -q '\.dump\.age' backup.list || ! grep -q 'objects/venues/rehearsal' backup.list; then
  die 'the backup is not complete'
fi
[[ "$(mc "mc --insecure cat local/tableflow-backup/objects/${image_key}.age" | head -c 21)" == age-encryption.org/v1 ]] \
  || die 'the backup is not encrypted'
dc logs --no-log-prefix catcher | has -q heartbeat || die 'the monitor was not told'
ok 'database and images are in the backup bucket, encrypted; the monitor was told'

say 'Restore drill'
# Beside its own network, the drill gets the one where the stand-in bucket is.
TABLEFLOW_DRILL_OPTIONS="--network ${COMPOSE_PROJECT_NAME}_edge --volume ${work}/certs:/etc/tableflow/certs:ro --env NODE_EXTRA_CA_CERTS=/etc/tableflow/certs/supabase-ca.crt"   bash restore-drill.sh offline/age.key

say 'Disaster: the server with its settings, the database and the images are gone'
bash save-settings.sh
mv tableflow-settings-*.tar.age offline/
cp images.env images.env.new
dc down --timeout 10 > /dev/null 2>&1
docker volume rm "${COMPOSE_PROJECT_NAME}_db-data" "${COMPOSE_PROJECT_NAME}_redis-data"   "${COMPOSE_PROJECT_NAME}_caddy-data" > /dev/null
rm -rf .env images.env images.env.previous env/*.env certs
lost="${SECONDS}"
docker run --rm --interactive --volume "${work}/offline/age.key:/age.key:ro" --user 0   --entrypoint age "tableflow-ops:${tag}" -d -i /age.key < offline/tableflow-settings-*.tar.age | tar x
standins_up
mc "mc --insecure rm --quiet local/tableflow/${image_key}" > /dev/null
provision
bash restore.sh offline/age.key
bash deploy.sh
dc cp caddy:/data/caddy/pki/authorities/local/root.crt standins/caddy-root.crt > /dev/null 2>&1
smoke > /dev/null
[[ "$(mc "mc --insecure cat local/tableflow/${image_key}")" == a-picture ]] || die 'the image did not come back'
dc run --rm --no-TTY ops bootstrap-platform-admin --email second@tableflow.test --name Second \
  --print-link > bootstrap.log 2>&1 && die 'the restored database has no administrator'
ok "everything is back $((SECONDS - lost)) s after the loss"

say 'REHEARSAL PASSED'
