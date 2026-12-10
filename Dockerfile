# syntax=docker/dockerfile:1.7
#
# TableFlow container images (phase 12). One Dockerfile, four targets:
#
#   docker build --target api    -t tableflow-api .
#   docker build --target worker -t tableflow-worker .
#   docker build --target ops    -t tableflow-ops .       # migrations, verify, restore drill, bootstrap
#   docker build --target web    -t tableflow-web \
#     --build-arg NEXT_PUBLIC_API_ORIGIN=https://api.staging.example.hr .
#
# api, worker and ops images are the same for every environment (all settings
# come from the environment at run time). The web image is built PER
# ENVIRONMENT: the API origin is compiled into the browser code (A-160).
#
# Every image runs as the unprivileged `node` user, holds no secret and no
# .env file, and ships only what scripts/package-service.sh packages (the
# same script the e2e run against packaged services uses: `pnpm e2e:artifacts`).

# ---- the base image: ONE place, pinned by tag and digest (A-180 addendum) -------
# The tag says what it is, the digest exactly which build of it. Every stage
# starts from this one. It is a FROM line, not an ARG, so that Dependabot (docker,
# weekly) can propose the next digest in a reviewed PR (A-168).
FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS node-base

# ---- build: the whole workspace, installed from the lockfile -------------------
FROM node-base AS build
ENV CI=1 \
    NEXT_TELEMETRY_DISABLED=1 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
# Prisma picks its engine by the OpenSSL it detects at install: without openssl
# here it fetched the openssl-1.1.x engine, the ops image (OpenSSL 3) wanted
# the 3.0.x one, and `ops migrate` failed trying to download it into the
# read-only /app.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl \
 && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
WORKDIR /repo
# Manifests first: the dependency layer is cached until a manifest or the lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc .nvmrc ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/api-client/package.json packages/api-client/
COPY packages/config/package.json packages/config/
COPY packages/database/package.json packages/database/
COPY packages/shared/package.json packages/shared/
COPY packages/types/package.json packages/types/
COPY packages/ui/package.json packages/ui/
COPY packages/validation/package.json packages/validation/
COPY load/package.json load/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store && pnpm install --frozen-lockfile
COPY . .
# A-196: every image fails to build while an installed copy of a package is
# below its security floor (offline, deterministic: no advisory lookup).
RUN pnpm deps:floors
RUN pnpm db:generate

FROM build AS package-api
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store bash scripts/package-service.sh api /out

FROM build AS package-worker
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store bash scripts/package-service.sh worker /out

FROM build AS package-ops
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store bash scripts/package-service.sh ops /out

FROM build AS package-web
ARG NEXT_PUBLIC_API_ORIGIN
ARG NEXT_PUBLIC_STORAGE_UPLOAD_ORIGIN=
RUN test -n "${NEXT_PUBLIC_API_ORIGIN}" || { echo "--build-arg NEXT_PUBLIC_API_ORIGIN is required" >&2; exit 1; }
RUN bash scripts/package-service.sh web /out \
 && pnpm --filter @tableflow/web run check:bundle --image

# ---- runtime base ----------------------------------------------------------------
FROM node-base AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Every fix Debian has published for bookworm, at build time (A-180 addendum):
# the base image lags behind, and a list of packages ran behind Debian. This
# layer follows the Debian mirror of the build day; what is deployed is the
# image CI built and scanned, by its digest (DEPLOYMENT.md).
# The services run `node` only: the package managers of the base image are
# never used at run time, and their own dependencies carry vulnerabilities
# (Trivy, A-180). Removed, not patched.
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
# Files belong to root and are read-only for the process user.
USER node
STOPSIGNAL SIGTERM

FROM runtime AS api
COPY --from=package-api --chown=root:root /out /app
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.API_PORT||3001)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# telemetry.mjs is preloaded so tracing can wrap http/express/pg/ioredis; it is a
# no-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
CMD ["node", "--import", "./dist/telemetry.mjs", "--enable-source-maps", "dist/main.mjs"]

FROM runtime AS worker
COPY --from=package-worker --chown=root:root /out /app
EXPOSE 3002
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.WORKER_HEALTH_PORT||3002)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "--enable-source-maps", "dist/main.mjs"]

FROM runtime AS web
COPY --from=package-web --chown=root:root /out /app
ENV PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/login').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]

# ops: PostgreSQL 17 client tools (pg_dump/pg_restore) from the PostgreSQL
# project's repository (Debian bookworm ships 15). pg_dump refuses a server
# newer than itself and Supabase runs 17 (A-217); 17 also reads a server 16.
# age encrypts the backups.
FROM node-base AS ops
USER root
# Every Debian fix first, as in `runtime` (A-180 addendum).
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends ca-certificates postgresql-common \
 && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
 && apt-get install -y --no-install-recommends postgresql-client-17 age \
 && rm -rf /var/lib/apt/lists/* \
 # ssl-cert (a dependency of postgresql-common) generates a snakeoil key pair
 # at install; nothing here serves TLS, so no private key stays in the image.
 && rm -f /etc/ssl/private/ssl-cert-snakeoil.key /etc/ssl/certs/ssl-cert-snakeoil.pem
# As in `runtime`: ops runs `node` and the Prisma CLI under node, never npm (A-180).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
ENV NODE_ENV=production \
    PATH=/usr/lib/postgresql/17/bin:$PATH
WORKDIR /app
COPY --from=package-ops --chown=root:root /out /app
# /app is read-only for the process; snapshots go to a mounted volume or /tmp.
USER node
ENTRYPOINT ["node", "--enable-source-maps", "dist/ops.mjs"]
CMD ["verify"]
