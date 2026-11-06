#!/usr/bin/env bash
# Builds one deployable service into a self-contained directory: exactly what
# the container image ships (the Dockerfile runs this same script).
#
#   bash scripts/package-service.sh api    .artifacts/api     node dist/main.mjs
#   bash scripts/package-service.sh worker .artifacts/worker  node dist/main.mjs
#   bash scripts/package-service.sh ops    .artifacts/ops     node dist/ops.mjs <command>
#   bash scripts/package-service.sh web    .artifacts/web     node apps/web/server.js
#
# api, worker, ops: an esbuild bundle (workspace packages compiled in) next to
# a production-only node_modules installed from the lockfile (`pnpm deploy
# --prod`) with every package hoisted to the top, so the bundle resolves the
# dependencies of the workspace packages it contains. (`shamefully-hoist`, not
# `node-linker=hoisted`: the latter also rewrote the workspace's own
# node_modules.) ops also carries the Prisma CLI, schema and migrations, for
# `prisma migrate deploy`.
# web: the Next.js standalone server. NEXT_PUBLIC_API_ORIGIN (and optionally
# NEXT_PUBLIC_STORAGE_UPLOAD_ORIGIN) must be set: they are compiled into the
# browser code, so a web build belongs to ONE environment (A-160).
set -euo pipefail

service="${1:-}"
out="${2:-}"
if [[ -z "${service}" || -z "${out}" ]]; then
  echo "usage: package-service.sh <api|worker|ops|web> <out-dir>" >&2
  exit 2
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${root}"
# The output directory is emptied first: only under .artifacts/ in the
# repository, or outside the repository entirely (/out in the image build).
target="$(realpath -m "${out}")"
case "${target}" in
  "${root}/.artifacts/"?*) ;;
  "${root}" | "${root}/"*)
    echo "refusing to replace ${out}: use a directory under .artifacts/ or outside the repository" >&2
    exit 2
    ;;
  /) echo "refusing to replace /" >&2; exit 2 ;;
esac
rm -rf "${out}"
mkdir -p "${out}"
out="$(cd "${out}" && pwd)"
staging="$(mktemp -d)"
trap 'rm -rf "${staging}"' EXIT

deploy_package() {
  # $1 = workspace package, $2 = extra pnpm deploy flags
  # shellcheck disable=SC2086
  pnpm --filter "$1" deploy ${2:-} --config.shamefully-hoist=true "${staging}/deploy" > /dev/null
  # -P: keep the (relative) links into node_modules/.pnpm as links.
  cp -RP "${staging}/deploy/node_modules" "${out}/node_modules"
}

case "${service}" in
  api | worker)
    pnpm --filter "@tableflow/${service}" run build
    deploy_package "@tableflow/${service}" --prod
    mkdir -p "${out}/dist"
    cp "apps/${service}/dist/main.mjs" "apps/${service}/dist/main.mjs.map" "${out}/dist/"
    if [[ "${service}" == api ]]; then
      pnpm exec tsx scripts/bundle.ts api-telemetry
      cp apps/api/dist/telemetry.mjs apps/api/dist/telemetry.mjs.map "${out}/dist/"
    fi
    printf '{ "name": "tableflow-%s", "private": true, "type": "module" }\n' "${service}" \
      > "${out}/package.json"
    ;;
  ops)
    pnpm exec tsx scripts/bundle.ts ops
    # Not --prod: the Prisma CLI (a devDependency of the package) runs the migrations.
    deploy_package "@tableflow/database"
    # The package's test tools came along. Never used by ops; vite's own esbuild
    # (an old Go standard library) fails the image scan (A-180).
    (
      cd "${out}/node_modules"
      rm -rf vite vitest @vitest .bin/vite .bin/vitest \
        .pnpm/vite@* .pnpm/vitest@* .pnpm/@vitest+* \
        .pnpm/esbuild@0.25.12 .pnpm/@esbuild+*@0.25.12
    )
    mkdir -p "${out}/dist"
    cp packages/database/dist/ops.mjs packages/database/dist/ops.mjs.map "${out}/dist/"
    cp -R packages/database/prisma "${out}/prisma"
    rm -f "${out}/prisma/seed.ts"
    cp packages/database/prisma.config.ts "${out}/prisma.config.ts"
    printf '{ "name": "tableflow-ops", "private": true, "type": "module" }\n' > "${out}/package.json"
    ;;
  web)
    : "${NEXT_PUBLIC_API_ORIGIN:?NEXT_PUBLIC_API_ORIGIN must be set for a web build}"
    NEXT_OUTPUT=standalone NEXT_TELEMETRY_DISABLED=1 pnpm --filter @tableflow/web run build
    cp -R apps/web/.next/standalone/. "${out}/"
    mkdir -p "${out}/apps/web/.next"
    cp -R apps/web/.next/static "${out}/apps/web/.next/static"
    cp -R apps/web/public "${out}/apps/web/public"
    ;;
  *)
    echo "unknown service: ${service}" >&2
    exit 2
    ;;
esac

echo "packaged ${service} -> ${out}"
