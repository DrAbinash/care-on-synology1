# syntax=docker/dockerfile:1.7

# =============================================================================
# Care Diagnostics ERP — multi-stage Dockerfile
# Version metadata is injected at build time via --build-arg
# and baked into the API image as environment variables.
# =============================================================================

# Build-time version metadata (set by docker-compose build args from
# deploy-synology.sh / .env). Defaults below are placeholders only — a normal
# Synology deploy always overrides them with live Git + version.json values.
ARG ERP_VERSION=0.0.0
ARG BUILD_NUMBER=0
ARG RELEASE_NAME=dev
ARG GIT_COMMIT=unknown
ARG GIT_BRANCH=unknown
ARG GIT_TAG=unknown
ARG BUILD_DATE=unknown

# -----------------------------------------------------------------------------
# Stage: base
# Installs pnpm + every workspace dependency.
# -----------------------------------------------------------------------------
FROM node:22-bookworm-slim AS base
RUN corepack enable \
 && corepack prepare pnpm@10.33.0 --activate
WORKDIR /repo

# Copy the full repo
COPY . .

# [PNPM V10 + REPLIT FIX]
# pnpm v10 crashes on unapproved builds, so we disable strict-dep-builds.
# We also use bookworm-slim (Debian) instead of Alpine, because Replit
# uses Debian. This ensures all the native performance files (like Rollup)
# match the lockfile perfectly, completely eliminating MODULE_NOT_FOUND errors!
RUN pnpm config set strict-dep-builds false && \
    echo "" > ./scripts/preinstall-check.cjs && \
    pnpm install --frozen-lockfile --ignore-scripts && \
    pnpm rebuild

# -----------------------------------------------------------------------------
# Stage: api-build
# -----------------------------------------------------------------------------
FROM base AS api-build
RUN pnpm --filter @workspace/api-server run build \
 && pnpm --filter @workspace/api-server --prod --ignore-scripts deploy --legacy /api-deploy

# Build identity, resolved from THIS checkout rather than from .env. The ARGs
# below are what compose passes in from .env; they are recorded as *declared*
# values and used only when the checkout's refs are unreadable. This is the only
# stage that can see .git, so the identity is computed here and copied forward.
ARG GIT_COMMIT=unknown
ARG GIT_BRANCH=unknown
ARG GIT_TAG=unknown
RUN node scripts/build-identity.mjs \
      --git-dir .git \
      --artifact ./artifacts/api-server/dist/index.mjs \
      --version-file version.json \
      --declared-commit "${GIT_COMMIT}" \
      --declared-branch "${GIT_BRANCH}" \
      --declared-tag "${GIT_TAG}" \
      --out ./build-info.json \
 && cat ./build-info.json


# -----------------------------------------------------------------------------
# Stage: api
# -----------------------------------------------------------------------------
FROM node:22-bookworm-slim AS api

# Install tini (process supervisor), curl (health check probe), and DCMTK.
# curl MUST be installed in this final runtime stage, NOT only in the
# builder. node:22-bookworm-slim is a Debian slim image — curl is NOT
# pre-installed, which is why the healthcheck was failing with
# "curl: not found" even though the container started successfully.
# dcmtk provides echoscu / findscu / dump2dcm, used by the PACS layer for real
# C-ECHO connectivity tests, C-FIND queries, and generating Orthanc modality
# worklist (.wl) files. Without it those paths fall back to TCP-reachability only.
# openssl is the BINARY (not just libssl) that lib/backupCrypto.ts shells out to
# via spawn("openssl", …). It is deliberately the openssl CLI rather than a Node
# reimplementation so backups stay byte-compatible with the Synology shell
# scripts and can be decrypted with nothing but openssl on a bare machine.
# It is NOT pre-installed on node:22-bookworm-slim, and because the backup code
# correctly refuses to ever write an unencrypted backup, its absence meant EVERY
# backup failed with "Backup encryption failed (openssl exit -1): openssl failed
# to start: spawn openssl ENOENT" — silently, for 16 days, until the backup
# dead-man alert reported "last successful backup was 395.1h ago".
# postgresql-client-16 provides pg_dump AND psql, both of which the backup/
# restore path shells out to. Without pg_dump every scheduled backup silently
# fell through to exportDatabaseSqlFallback(), whose own header states it is
# "DATA ONLY ... does NOT contain CREATE TABLE/INDEX statements" — so the
# nightly 191 MB artifacts were NOT restorable, while the job, the SHA-256 and
# the dead-man alert all reported green. psql is needed too: both
# scripts/synology-restore.sh and the in-app restore pipe into it.
#
# It MUST be the PGDG build of major 16, not Debian bookworm's default: bookworm
# ships client 15, and pg_dump refuses outright when the server is newer
# ("aborting because of server version mismatch") — the server here is 16.14.
# The version assertion at the end fails the build rather than shipping an image
# that would silently fall back again.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini curl dcmtk openssl ca-certificates gnupg \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
      -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] http://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-16 \
 && apt-get purge -y gnupg && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* \
 && pg_dump --version && psql --version \
 && pg_dump --version | grep -q " 16\." \
 && openssl version

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
ENV LOG_LEVEL=info

# Where Playwright looks for its browsers. Set here, before the browser step
# below installs into it, so the build and the running server read the same
# path; without it Playwright resolves to /root/.cache/ms-playwright in the
# build stage and finds nothing at runtime.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Version metadata — baked in at build time, readable at runtime
ARG ERP_VERSION=0.0.0
ARG BUILD_NUMBER=0
ARG RELEASE_NAME=dev
ARG GIT_COMMIT=unknown
ARG GIT_BRANCH=unknown
ARG GIT_TAG=unknown
ARG BUILD_DATE=unknown
ENV ERP_VERSION=${ERP_VERSION}
ENV BUILD_NUMBER=${BUILD_NUMBER}
ENV RELEASE_NAME=${RELEASE_NAME}
ENV GIT_COMMIT=${GIT_COMMIT}
ENV GIT_BRANCH=${GIT_BRANCH}
ENV GIT_TAG=${GIT_TAG}
ENV BUILD_DATE=${BUILD_DATE}

COPY --from=api-build /repo/artifacts/api-server/dist             ./dist
COPY --from=api-build /repo/artifacts/api-server/package.json     ./package.json
COPY --from=api-build /api-deploy/node_modules                    ./node_modules
# Server-rendered PDFs — the report PDF a staff member downloads, the PDF a
# patient opens from the WhatsApp link, the day-close summary PDF, and the
# encapsulated PDF a report is archived into PACS with — are drawn by a headless
# Chromium through Playwright (`lib/htmlToPdf.ts`, `lib/pacsArchive.ts`).
#
# Until 2026-11-25 this image had no browser, so all four doors failed. Measured
# inside the running production container: `playwright` 1.62.1 is installed and
# requireable, and `chromium.launch()` answered
# "Executable doesn't exist at /root/.cache/ms-playwright/chromium_headless_shell-…/
# chrome-headless-shell". The base stage installs with `pnpm install
# --ignore-scripts`, which skips Playwright's own browser download, and a browser
# downloaded in the build stage would not have survived anyway — this stage
# copies only `node_modules`. The production database is the record of what that
# cost: `radiology_pacs_archive_revisions` has 0 rows, and the one study ever
# archived reads `pacs_archive_status = failed`. Nothing was ever archived as a
# PDF, from the first deploy.
#
# The binary that message names is the one a headless launch picks — NOT the one
# `chromium.executablePath()` reports, which is the full Chromium (measured:
# `…/chromium-1234/chrome-win64/chrome.exe`, while `launch()` went looking for
# `chromium_headless_shell-1234`). playwright-core 1.62.1 decides this in
# `getExecutableName()`: `options.headless ? "chromium-headless-shell" :
# "chromium"`, and a launch with no `headless` option is headless. So
# `--only-shell` is exactly the right install, and a check that looked at
# `executablePath()` would have failed this build on an image that renders
# perfectly.
#
# `--only-shell` pays for one small browser instead of two; the shell and the
# full Chromium were compared locally rendering the same report HTML and produced
# identical 40,884-byte PDFs with the same extracted text.
#
# The step then RENDERS a PDF and inspects the bytes, in the style of the
# `pg_dump --version` assertion above. This file has already been burned twice
# by a binary that was simply not there (openssl ENOENT silenced every backup
# for 16 days; pg_dump falling back to a data-only dump that could not be
# restored). A browser that is present but cannot draw text-bearing pages — no
# shared libraries, no fonts — is the same class of failure, so it is refused at
# build time rather than discovered on a patient's report. The check launches
# rather than probing a path, because the launch is what the renderer does.
RUN apt-get update \
 && node ./node_modules/playwright/cli.js install --only-shell --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* \
 && node -e 'const {chromium}=require("playwright");chromium.launch({args:["--no-sandbox","--disable-setuid-sandbox"]}).then(async(b)=>{const pg=await b.newPage();await pg.setContent("<html><head><style>@page{size:A4}</style></head><body><h1>CARE PDF RENDER CHECK</h1></body></html>",{waitUntil:"networkidle"});const pdf=await pg.pdf({printBackground:true,preferCSSPageSize:true});await b.close();const s=pdf.toString("latin1");if(!s.startsWith("%PDF")||!s.includes("FontFile")){console.error("[pdf] rendered bytes are not a text-bearing PDF ("+pdf.length+" bytes)");process.exit(1);}console.log("[pdf] renderer ok, "+pdf.length+" bytes");}).catch((e)=>{console.error("[pdf] renderer check failed: "+String(e.message).split("\n")[0]);process.exit(1);});'
COPY --from=api-build /repo/scripts/bootstrap-hope-care-integration.mjs ./scripts/bootstrap-hope-care-integration.mjs
COPY --from=api-build /repo/docker/api-entrypoint.sh              ./docker/api-entrypoint.sh
# Bake version.json into the image so /api/system/version can read it
COPY --from=api-build /repo/version.json                          ./version.json
# Self-derived build identity, computed in api-build where the checkout's .git
# refs are still visible and copied forward unchanged. The ARGs above come from
# .env, and only deploy-synology.sh rewrites .env, so a rebuild started from
# Docker CLI or DSM Container Manager re-bakes the PREVIOUS deploy's SHA into
# NEWER code: /health reported 2d51e8d7 (2026-09-16) while ./dist held code
# merged 2026-10-12. build-info.json is the statement that cannot go stale, and
# `identitySource` says honestly whether it was resolved or merely declared.
COPY --from=api-build /repo/build-info.json                      ./build-info.json
# The radiologist's own reporting documents, which the Composer's reference-knowledge
# retrieval reads at request time (`reportComposer/knowledgeCorpus.ts`).
#
# The destination is a contract, not a preference: that loader resolves
# `join(process.cwd(), "ai-knowledge", "care-radiologist")` and this stage's WORKDIR is /app,
# so the packaged corpus must land at /app/ai-knowledge/care-radiologist.
# `knowledgePackaging.test.ts` pins both halves of that sentence, and a container without the
# directory is not a failure — the loader reports it and composes exactly as CARE did before.
#
# `originals/*.zip` never reaches the build context (`.dockerignore` excludes `**/*.zip`), so
# what ships is the documents plus their own `SHA256SUMS` manifest — which is also how a
# retrieved passage gets a version an auditor can re-check.
COPY --from=api-build /repo/ai-knowledge/care-radiologist        ./ai-knowledge/care-radiologist
# The letter-pad mark that server-rendered print/PDF HTML inlines as a data URL
# (`lib/careLetterheadLogo.ts`). The destination is the loader's own contract, not
# a preference: it tries `join(process.cwd(), "public/care-diagnostics-letterhead-logo.png")`
# and this stage's WORKDIR is /app, so the file has to sit at
# /app/public/care-diagnostics-letterhead-logo.png. Without it every candidate
# misses, the loader returns an empty string — chosen deliberately over a
# site-relative path that breaks in srcDoc print popups — and the signed PDF
# prints the clinic's NAME where its logo should be. The SPA ships the same PNG
# in its own bundle, which is why the on-screen header looked fine while the
# document emailed to a referrer did not.
COPY --from=api-build /repo/artifacts/diagnostic-erp/public/care-diagnostics-letterhead-logo.png ./public/care-diagnostics-letterhead-logo.png
RUN chmod +x ./docker/api-entrypoint.sh

EXPOSE 8080

# ── Health check baked into the image ─────────────────────────────────────────
# Uses GET /health which is registered directly on the Express app at
# app.ts:111 — no /api prefix, no auth, no rate-limit, no database query.
# It returns {"ok":true,...} immediately once Node is listening.
#
# Why /health, not /api/health/schema:
#   /api/health/schema checks that db-patch-v2 ran AND critical schema
#   columns exist. If either check fails (e.g. the schema_deploy_state
#   table doesn't exist yet on a fresh database), this endpoint returns
#   503 forever, permanently marking the container unhealthy regardless
#   of whether the application is actually serving traffic. This is the
#   wrong probe for a Docker HEALTHCHECK (liveness) — it's a readiness
#   probe that belongs in docker-compose depends_on conditions, where it
#   already lives (see the care-web service below).
#
# Timing:
#   start_period: 60s — gives the application enough time to run its
#     in-process startup tasks (bootstrap admin seed, PACS settings seed,
#     runtime column patches) before the first check fires. The logs show
#     these complete before "Server listening", so 60s is conservative.
#   interval: 15s, timeout: 10s, retries: 5 — after the start period,
#     checks every 15 seconds. 5 consecutive failures (75s) are required
#     before Docker marks the container unhealthy. This tolerates brief
#     transient failures (GC pause, momentary DB hiccup) without
#     triggering a false unhealthy state.
HEALTHCHECK --interval=15s --timeout=10s --start-period=60s --retries=5 \
  CMD curl -fsS http://localhost:8080/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
# Runs Hope↔Care partner bootstrap (when env is set), then starts the API.
CMD ["./docker/api-entrypoint.sh"]


# -----------------------------------------------------------------------------
# Stage: web-build
# -----------------------------------------------------------------------------
FROM base AS web-build

# Same GIT_COMMIT stamp as the api stage — baked into the SPA via Vite
# (import.meta.env.VITE_GIT_COMMIT). Defaults to unknown when unset.
ARG GIT_COMMIT=unknown
ENV GIT_COMMIT=${GIT_COMMIT}
ENV VITE_GIT_COMMIT=${GIT_COMMIT}
ENV CARE_GIT_SHA=${GIT_COMMIT}

# [CRITICAL OOM FIX FOR SYNOLOGY NAS]
# Forces Docker to wait for the API build to finish before starting Web
COPY --from=api-build /repo/package.json /tmp/wait-for-api.json

RUN BASE_PATH=/ \
    pnpm --filter @workspace/clinic-site run build
RUN BASE_PATH=/erp/ \
    pnpm --filter @workspace/diagnostic-erp run build


# -----------------------------------------------------------------------------
# Stage: web
# Static nginx image that serves both SPAs and forwards /api/* to api svc.
# -----------------------------------------------------------------------------
FROM nginx:alpine AS web
COPY --from=web-build /repo/artifacts/clinic-site/dist/public              /usr/share/nginx/html/site
COPY --from=web-build /repo/artifacts/diagnostic-erp/dist/public           /usr/share/nginx/html/erp
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80

# Web-container health check — hits GET /nginx-health, a 200 served by nginx
# ITSELF (no api upstream), so the web container's health reflects "nginx is
# serving" without coupling to the api container (which has its own health
# gate via depends_on). busybox wget ships in nginx:alpine, so no extra
# install. Liveness, not a deep readiness probe — deliberately independent of
# the api to avoid a false-unhealthy web container during an api restart.
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD wget -q -O /dev/null http://localhost:80/nginx-health || exit 1


# Stage: migrate
# -----------------------------------------------------------------------------
FROM base AS migrate
WORKDIR /repo
CMD ["pnpm", "--filter", "@workspace/db", "run", "push-ci"]
