#!/usr/bin/env bash
# =============================================================================
# synology-nightly-dumps.sh — publish the nightly care/hope dumps atomically
# =============================================================================
# DSM Task Scheduler tasks 15 and 16 dump the two live patient databases into
# /volume1/docker/backups/postgres/{care,hope} with an inline command shaped like:
#
#   docker exec care-db pg_dump -U erp -d diagnostic_erp -Fc > \
#     /volume1/docker/backups/postgres/care/care_erp_$(date +%F_%H-%M).dump
#
# The shell creates that file the moment it starts the pipeline — before Docker
# has been asked anything. So when the daemon is wedged (the 18 Nov and 22 Nov
# 2026 incidents) the job still leaves a today-dated artifact, and it is 0 bytes.
# Measured 2026-11-22 in the care directory: 62 files, 23 of them empty, and the
# newest was one of the empties. A retention job that deletes by age, a directory
# listing, and the old preflight freshness rule all read that as "backup ran
# today": the newest *restorable* care dump was 24.6 h old and passed a 26 h
# limit. An empty file dated today is worse than no file at all, because it looks
# like a backup.
#
# WHAT THIS DOES DIFFERENTLY
#   Dump to `<name>.part` in the same directory, prove five things about it, and
#   only then `mv` it into place. `mv` within a filesystem is atomic, so a reader
#   sees either the previous good dump or this verified one — never a half-written
#   file. Every failure path discards the partial and exits non-zero WITHOUT
#   touching the existing copies, so the directory's newest file stays the newest
#   file that actually works.
#
#   The five proofs, weakest first, and why each earns its place:
#     1. pg_dump's exit status    — a wedged daemon returns 124 from `timeout`
#                                   or non-zero from docker; the redirect alone
#                                   cannot tell the two apart from success.
#     2. non-empty                — the 0-byte class itself.
#     3. the `PGDMP` magic bytes  — custom-format archives start with them, so a
#                                   stray CLI error captured into the file is
#                                   rejected. scripts/verify-backup-restore.sh
#                                   made the same choice for the .sql.gz family
#                                   (it sniffs gzip's 1f8b rather than trusting
#                                   the extension).
#     4. a size floor             — a dump of the wrong or an emptied database is
#                                   a real archive and a useless backup.
#     5. `pg_restore --list`      — reads the archive's table of contents. A dump
#                                   the pipe lost halfway through has valid magic
#                                   and a plausible size but no complete TOC.
#                                   This is also the documented restore command
#                                   for these files (docs and the pre-deploy
#                                   checklist both use `pg_restore --clean
#                                   --no-owner`), so the check proves the artifact
#                                   in the same currency the recovery will spend
#                                   it in.
#
# NOT A SECOND BACKUP PIPELINE
#   scripts/synology-nas-backup.sh is the clinic's primary backup and stays that:
#   plain-format gzip of CARE with a sidecar manifest, census bracket and optional
#   encryption. This script writes only the two custom-format pairs the DSM tasks
#   already write, in the same directories and with the same filenames, so the
#   existing retention `find ... -mtime +60 -delete` leg, the in-app inventory and
#   the `backup.dump_lineages` preflight row all keep working unchanged. It is a
#   producer fix, not a new recovery design, and it deliberately publishes no
#   sidecar: a `-Fc` dump has no `.meta` sibling, which is exactly why those two
#   directories are judged by their own preflight row rather than folded into
#   `backup.metadata`.
#
# SETUP (the owner handover — one command per task, replacing the inline dump).
#   The checkout lives one level BELOW the runtime scripts dir: on this NAS
#   /volume1/docker/care-erp-github holds loose copies of deploy.sh and the
#   probes, and /volume1/docker/care-erp-github/scripts does not exist (measured
#   2026-11-22). Use the path under the checkout, which is where this file ships:
#   Task 15 (care):  bash /volume1/docker/care-erp-github/care-on-synology1/scripts/synology-nightly-dumps.sh care
#   Task 16 (hope):  bash /volume1/docker/care-erp-github/care-on-synology1/scripts/synology-nightly-dumps.sh hope
#   Keep each task's existing retention leg after the call; this script deletes
#   nothing. Run as root, as those tasks already do. No passphrase, no credential
#   ever appears on a command line: pg_dump authenticates inside its own container
#   the way the current tasks already do.
# =============================================================================
set -euo pipefail

# Appended, never prepended: DSM/cron hands this script a thin PATH in which
# Synology's docker (/usr/local/bin) is missing, and a test harness that stubs
# `docker` on PATH must not be overtaken by the real binary.
PATH="${PATH}:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

DUMP_ROOT="${DUMP_ROOT:-/volume1/docker/backups/postgres}"
# A dump is written by a job that has already been observed to hang on a wedged
# daemon, so the run is bounded. 1800 s is generous against the measured sizes
# (care ~729 MB, hope ~695 KB custom-format).
DUMP_TIMEOUT="${DUMP_TIMEOUT:-1800}"
# Below this the archive is treated as useless regardless of its magic: measured
# real sizes are ~1000x above it, so it only ever catches a stub of a dump.
MIN_BYTES="${MIN_BYTES:-10240}"
LOG_FILE="${LOG_FILE:-/volume1/docker/care-deploy-logs/nightly-dumps.log}"

# The log lives outside the dump directories on purpose: those two directories
# are what the preflight row and the recovery SOP read, and a job log among the
# artifacts is one more thing for a future reader to mistake for a backup.
mkdir -p "$(dirname "${LOG_FILE}")" 2>/dev/null || LOG_FILE=/dev/null

# `|| true`: a log that cannot be written must never be the reason a verified
# dump is discarded or a good artifact is left unpublished.
log(){ echo "[$(date +%Y-%m-%dT%H:%M:%S)] $*" | tee -a "${LOG_FILE}" 2>/dev/null || true; }
die(){ log "ERROR: $*"; exit 1; }

for bin in docker; do
  command -v "$bin" >/dev/null 2>&1 || die "required command '$bin' is not on PATH"
done
# Bounded runs need `timeout`; if this box has no timeout(1), say so rather than
# silently running an unbounded dump.
if command -v timeout >/dev/null 2>&1; then
  run_bounded(){ timeout "$1" "${@:2}"; }
else
  log "WARNING: timeout(1) is unavailable — dumps and pg_restore checks will run unbounded"
  run_bounded(){ shift; "$@"; }
fi

TARGET="${1:-all}"
case "${TARGET}" in
  care) TARGETS="care" ;;
  hope) TARGETS="hope" ;;
  all)  TARGETS="care hope" ;;
  *) die "usage: $0 [care|hope|all] (got '${TARGET}')" ;;
esac

RC_TOTAL=0

# Defaults are the containers, roles and databases measured on this NAS on
# 2026-11-22 (`docker inspect care-db` -> POSTGRES_USER=erp / diagnostic_erp;
# `hope_hospital_db` -> postgres / hospital_erp). Override per deployment.
settings(){
  case "$1" in
    care)
      SET_CONTAINER="${CARE_DB_CONTAINER:-care-db}"
      SET_ROLE="${CARE_DB_USER:-erp}"
      SET_DB="${CARE_DB_NAME:-diagnostic_erp}"
      SET_DIR="${CARE_DUMP_DIR:-${DUMP_ROOT}/care}"
      SET_PREFIX="care_erp" ;;
    hope)
      SET_CONTAINER="${HOPE_DB_CONTAINER:-hope_hospital_db}"
      SET_ROLE="${HOPE_DB_USER:-postgres}"
      SET_DB="${HOPE_DB_NAME:-hospital_erp}"
      SET_DIR="${HOPE_DUMP_DIR:-${DUMP_ROOT}/hope}"
      SET_PREFIX="hope_erp" ;;
  esac
}

for NAME in ${TARGETS}; do
  settings "${NAME}"
  TS="$(date +%F_%H-%M)"
  DEST="${SET_DIR}/${SET_PREFIX}_${TS}.dump"
  PARTIAL="${DEST}.part"
  RC=0

  mkdir -p "${SET_DIR}" || { log "ERROR: ${NAME}: cannot create ${SET_DIR}"; RC_TOTAL=1; continue; }
  [ -d "${SET_DIR}" ] || { log "ERROR: ${NAME}: ${SET_DIR} is not a directory"; RC_TOTAL=1; continue; }
  [ -w "${SET_DIR}" ] || { log "ERROR: ${NAME}: ${SET_DIR} is not writable"; RC_TOTAL=1; continue; }
  # Filenames are minute-granular. Two runs in the same minute would otherwise
  # let a later, worse attempt overwrite an artifact this run already proved.
  if [ -e "${DEST}" ]; then
    log "ERROR: ${NAME}: refusing to overwrite ${DEST}, it is already published this minute"
    RC_TOTAL=1; continue
  fi

  # 1. the dump, bounded, into the partial — never straight to the published name.
  run_bounded "${DUMP_TIMEOUT}" docker exec "${SET_CONTAINER}" \
    pg_dump -U "${SET_ROLE}" -d "${SET_DB}" --format=custom > "${PARTIAL}" || RC=$?

  if [ "${RC}" -ne 0 ]; then
    # 124 is `timeout` killing a dump that never answered — the wedged-daemon case.
    rm -f "${PARTIAL}"
    log "ERROR: ${NAME}: pg_dump exited ${RC} (124 = timed out after ${DUMP_TIMEOUT}s) — nothing published, ${DEST} not created"
    RC_TOTAL=1; continue
  fi

  # 2. non-empty.
  if [ ! -s "${PARTIAL}" ]; then
    BYTES=$(wc -c < "${PARTIAL}" 2>/dev/null | tr -dc 0-9)
    rm -f "${PARTIAL}"
    log "ERROR: ${NAME}: pg_dump exited 0 but wrote ${BYTES:-0} bytes — nothing published"
    RC_TOTAL=1; continue
  fi

  # 3. custom-format magic.
  MAGIC="$(head -c 5 "${PARTIAL}" 2>/dev/null | tr -d '\n' || true)"
  if [ "${MAGIC}" != "PGDMP" ]; then
    rm -f "${PARTIAL}"
    log "ERROR: ${NAME}: artifact does not start with PGDMP (got '${MAGIC}') — not a PostgreSQL custom-format dump, nothing published"
    RC_TOTAL=1; continue
  fi

  # 4. size floor.
  BYTES=$(wc -c < "${PARTIAL}" | tr -dc 0-9)
  if [ "${BYTES}" -lt "${MIN_BYTES}" ]; then
    rm -f "${PARTIAL}"
    log "ERROR: ${NAME}: dump is ${BYTES} bytes, below the ${MIN_BYTES}-byte floor — refusing to publish it as a backup of ${SET_DB}"
    RC_TOTAL=1; continue
  fi

  # 5. the table of contents must read cleanly. Bounded for the same reason as
  # the dump: a wedged daemon stalls this call too.
  if ! run_bounded "${DUMP_TIMEOUT}" docker exec -i "${SET_CONTAINER}" \
       pg_restore --list --no-owner < "${PARTIAL}" > /dev/null; then
    rm -f "${PARTIAL}"
    log "ERROR: ${NAME}: pg_restore could not read the archive's table of contents — the dump is incomplete, nothing published"
    RC_TOTAL=1; continue
  fi

  if ! mv "${PARTIAL}" "${DEST}"; then
    rm -f "${PARTIAL}"
    log "ERROR: ${NAME}: could not publish ${DEST}"
    RC_TOTAL=1; continue
  fi

  log "OK: ${NAME} ${DEST} (${BYTES} bytes, custom format, TOC verified from ${SET_CONTAINER}/${SET_DB})"
done

exit "${RC_TOTAL}"
