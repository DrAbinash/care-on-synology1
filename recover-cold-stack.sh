#!/bin/bash
# =============================================================================
# CARE ERP — bring the stack UP after a box reboot (Synology)
# Dr. Abinash Kumar, Care Diagnostics, Deoghar
# =============================================================================
# THE DEFECT THIS IS FOR, MEASURED 2026-11-26
#   DSM installed an update at 01:40:25 (its own /etc/VERSION rewrite) and the box
#   booted at 01:49:12. dockerd answered at 01:52:17. The four ERP containers were
#   still `exited` at 02:20 and they only rose at 02:44, when a person reached a
#   root shell. Fifty-two minutes of a dark clinic AFTER the daemon was healthy,
#   with a watchdog running every five minutes the whole time.
#
#   Why the watchdog did nothing, precisely: recover-after-daemon-restart.sh
#   proves the cause before it touches anything, and its proof is a service-name
#   lookup run with `docker exec care-web nslookup api`. After a REBOOT care-web is
#   not running, so `docker exec` fails for all four names; the script correctly
#   refuses to restart the clinic on a guess and exits 9 —
#   "the DNS probe could not run … no action taken". rc=9 does not disarm the
#   guard, so it re-reported that same sentence every five minutes for the entire
#   outage. That script repairs a daemon restart under live-restore (containers
#   RUNNING, their embedded-DNS records GONE). A reboot is the other state: the
#   containers are DOWN. That is not a DNS fault, and there is nothing running to
#   exec into, so no amount of retrying the DNS half can reach it.
#
#   And `restart: unless-stopped` did not save it, which is the assumption this
#   whole family exists to stop making: the fresh daemon sat in state D through its
#   own container-restore step (cold btrfs mount, 123 images, 410 volumes), so the
#   restart policy never got to run before a human did.
#
# WHAT THIS DOES
#   Detects that one state and acts on it: the daemon SERVES, the ERP is DARK, the
#   box booted recently, and at least STACK_DOWN_MIN of the four ERP containers are
#   not running. Then it starts them in the order that works — db, redis, api, web —
#   through `docker compose up -d --no-deps <service>`, one at a time, waiting for
#   each to be USEFUL before the next (pg_isready, redis PONG). That is the
#   rehearsed heal of 26 Nov 02:14Z, not an invention: `up -d` re-applies
#   docker-compose.override.yml's pinned addresses instead of preserving whatever
#   drifted, and `--no-deps` keeps compose from pulling in a service nobody asked
#   for. One `up -d` for all four at once is what boots care-api against a Postgres
#   that is still starting (measured 2026-11-12: 57P03 on every startup step),
#   because compose does not honour the order you type services in.
#
# WHY IT IS ITS OWN FILE INSTEAD OF A LEG INSIDE THE SIBLING
#   Two things are true at once. This belongs with recover-after-daemon-restart.sh
#   — same locks, same exit-code meanings, and deliberately NOT the same socket
#   probe (that one refuses before it asks the daemon; see daemon_serves) — and the
#   two open PRs #1451 and #1462 are editing that exact file plus recover-guard.sh
#   right now. A third concurrent edit to a production recovery script does not merge
#   cleanly, and a mis-merged recovery path is worse than an unwired one. So the arm
#   ships complete and tested here, and the wiring is the change named at the bottom of
#   this header, for whoever lands the guard next.
#
# HOW IT PROTECTS THE CLINIC
#   * Default is --check. A bare run diagnoses and prints what --fix would do.
#     Every script in this family that can touch production starts by assuming the
#     operator did NOT mean it (2026-11-12: a deferred `systemctl restart` was
#     pasted from a chat message and took the ERP down mid-day).
#   * Every `docker` call is wrapped in `timeout`. An untimed inspect is what
#     silenced the watchdog for 45 minutes on 2026-11-22 while it held the lock.
#   * A command whose status decides an exit code is never left behind a pipe.
#     `if ! dc restart x | tee -a "$LOG"` reads TEE's status, not compose's — the
#     shape the sibling still carries. Here the output is captured, its own rc
#     checked, then echoed.
#   * It refuses to run beside a deploy (/tmp/care-deploy.lock) or beside itself,
#     and it never prints .env — it reads one key out of it.
#   * It never starts anything unless the box booted inside BOOT_MAX_AGE, so a
#     hand-stopped container in the middle of a working day gets a diagnosis and a
#     pointer, not an unattended `up`.
#   * It refuses on an exit code outside 0/143. Those two are what a graceful
#     SIGTERM leaves behind, measured across the 2026-11-10 census; 137 means the
#     kernel killed it, and starting it again inside the same pressure is a
#     decision for a person.
#   * Before it creates anything it PROVES care-db's named data volume exists, and
#     after the recreate it proves the volume is still the same one. An unattended
#     `up -d` that cannot show that is the one way this family could produce an
#     empty database wearing a healthy-looking tile.
#   * No verb that deletes, rebuilds or measures the array appears anywhere in this
#     file — not `down`, not `-v`/`--volum`-anything, not remove-image, not either
#     flavour of prune, not `--build`, not `--force`, and not the disk-usage query
#     that helped stall this box on 26 Nov. Pinned by a test over the whole text.
#
# USAGE
#   ./recover-cold-stack.sh              # read-only diagnosis
#   ./recover-cold-stack.sh --fix        # act
#
#   Unattended, as root, every 5 minutes beside the existing guard. Same install
#   rule recover-guard.sh follows: a SYMLINK into the checkout, so a deploy
#   refreshes it instead of leaving a second untracked copy of recovery logic.
#     cd /volume1/docker/care-erp-github
#     ln -sfn care-on-synology1/recover-cold-stack.sh recover-cold-stack.sh
#   then, in /etc/crontab:
#     */5 * * * * root /volume1/docker/care-erp-github/recover-cold-stack.sh --fix >> /volume1/docker/care-deploy-logs/recover-cold-stack.log 2>&1
#
#   WIRING INTO THE GUARD (not done here — see the header): in recover-guard.sh,
#   after the existing `"$SCRIPT" --fix` case block, add
#     "$COLD_SCRIPT" --fix; cold_rc=$?
#   log 0/4/9/11 without disarming, and disarm on 13/14/15 — those three are
#   "a start here would not be safe", which is the same class as its 5-8 set.
#   Its rc=9 line should then name this script, because after this lands that
#   sentence stops being the end of the story.
#
# EXIT CODES — the same MEANINGS as the sibling's where one exists, so a person
# reading one log is not learning a second vocabulary:
#   0  nothing to do (ERP answering, or recovered)
#   3  a deploy or another recovery holds a lock
#   4  dark for a reason that is NOT a cold stack
#   9  a probe could not run — never read as an answer
#   10 only --check ever returns this
#   11 the daemon does not serve
#   13 a container exited on something other than a stop, so it was not started
#   14 refused: recreating here could not be proven safe against the data volume
#   15 a service never became useful, or the ERP never answered after the start
# =============================================================================

set -u

# APPEND, never prepend: cron's PATH on DSM has no /usr/local/bin, which is where
# docker actually lives, and the harness drives this script by putting its stubs
# FIRST on PATH — prepending system dirs there silently defeats the stubs on Linux.
PATH="$PATH:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

DEPLOY_DIR="${DEPLOY_DIR:-/volume1/docker/care-erp-github/care-on-synology1}"
PROJECT_NAME="${PROJECT_NAME:-care-erp-github}"
LOG_DIR="${LOG_DIR:-/volume1/docker/care-deploy-logs}"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)"

DB_SERVICE="db";       DB_CONTAINER="care-db"
REDIS_SERVICE="redis"; REDIS_CONTAINER="care-redis"
API_SERVICE="api";     API_CONTAINER="care-api"
WEB_SERVICE="web";     WEB_CONTAINER="care-web"
ALL_CONTAINERS="$DB_CONTAINER $REDIS_CONTAINER $API_CONTAINER $WEB_CONTAINER"

DEPLOY_LOCK_DIR="${DEPLOY_LOCK_DIR:-/tmp/care-deploy.lock}"
COLD_LOCK_DIR="${COLD_LOCK_DIR:-/tmp/care-cold-stack.lock}"

DOCKER_SOCKET="${DOCKER_SOCKET:-/var/run/docker.sock}"
UPTIME_FILE="${UPTIME_FILE:-/proc/uptime}"
INSPECT_TIMEOUT="${INSPECT_TIMEOUT:-15}"
DAEMON_SERVE_TIMEOUT="${DAEMON_SERVE_TIMEOUT:-10}"
EXEC_TIMEOUT="${EXEC_TIMEOUT:-12}"
CURL_TIMEOUT="${CURL_TIMEOUT:-15}"
# A seam, not decoration: "curl is absent" and "curl answered" are different
# states for this script, and on a box with a system curl a harness cannot make the
# first one happen by arranging PATH. Point it at a missing path to test that an
# unrunnable probe exits 9 rather than being read as a dark clinic.
CURL_BIN="${CURL_BIN:-curl}"

# The reboot signature. 26 Nov: booted 01:49:12, stack still down at 02:20, so 6 h
# covers an overnight update with room — and excludes a mid-day hand-stop, which is
# the case that must never be answered by an unattended `up`.
BOOT_MAX_AGE="${BOOT_MAX_AGE:-21600}"
STACK_DOWN_MIN="${STACK_DOWN_MIN:-2}"
GRACEFUL_EXITS="${GRACEFUL_EXITS:-0 143}"

DB_READY_TIMEOUT="${DB_READY_TIMEOUT:-300}"
REDIS_READY_TIMEOUT="${REDIS_READY_TIMEOUT:-60}"
API_READY_TIMEOUT="${API_READY_TIMEOUT:-300}"
WEB_READY_TIMEOUT="${WEB_READY_TIMEOUT:-120}"
ENDPOINT_TIMEOUT="${ENDPOINT_TIMEOUT:-300}"
WAIT_STEP="${WAIT_STEP:-3}"

BOLD=$'\033[1m'; RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; NC=$'\033[0m'
info() { printf '%s▶%s %s\n' "$BOLD" "$NC" "$*"; }
ok()   { printf '%s✓%s %s\n' "$GREEN" "$NC" "$*"; }
warn() { printf '%s!%s %s\n' "$YELLOW" "$NC" "$*"; }

MODE="check"
while [ $# -gt 0 ]; do
  case "$1" in
    --fix|--recover) MODE="fix" ;;
    --check|--dry-run) MODE="check" ;;
    # The whole header, not a fixed line count: the exit-code table is the part an
    # operator at a desk at 02:00 needs, and it sits at the end, so `sed -n '2,90p'`
    # would print everything except the thing that tells them what rc=14 means.
    -h|--help) awk 'NR==1{next} /^set -u/{exit} {print}' "$0"; exit 0 ;;
    *) printf '%sUnknown argument %s%s (this script takes --check or --fix).\n' "$RED" "$1" "$NC" >&2; exit 2 ;;
  esac
  shift
done

if ! mkdir -p "$LOG_DIR" 2>/dev/null; then
  LOG_DIR="${TMPDIR:-/tmp}/care-recover-logs"
  mkdir -p "$LOG_DIR" 2>/dev/null || true
fi
LOG="${LOG_DIR}/recover-cold-stack-${RUN_ID}.log"

# Bounded like every other call. `compose up` is the one command here that talks
# to the daemon for as long as an image layer takes to unpack, and an untimed
# version of exactly this shape is what held /tmp/care-recover.lock for 45 minutes
# on 2026-11-22 while the daemon accepted the connection and never replied.
dc() { (cd "$DEPLOY_DIR" && timeout "${COMPOSE_TIMEOUT:-240}" docker compose -p "$PROJECT_NAME" "$@"); }
di() { timeout "$INSPECT_TIMEOUT" docker inspect "$@" 2>&1; }
di_q() { timeout "$INSPECT_TIMEOUT" docker inspect "$@" 2>/dev/null || true; }

# One key out of .env, never the file: it holds the database URL and the secrets.
host_port() {
  local p=""
  if [ -f "$DEPLOY_DIR/.env" ]; then
    p="$(sed -n 's/^HOST_PORT=//p' "$DEPLOY_DIR/.env" 2>/dev/null | tail -1 | tr -d '[:space:]')"
  fi
  printf '%s' "${p:-8888}"
}

code() { "$CURL_BIN" -s -o /dev/null -w '%{http_code}' --max-time "${3:-$CURL_TIMEOUT}" "$1$2" || true; }

# Does the daemon's HTTP layer answer? Asked over the socket with curl rather than
# through the CLI, because the CLI is exactly the thing that hangs (2026-11-22) and
# `curl --max-time` cannot be swallowed by a daemon that accepts the connection and
# never replies. 2 (curl absent) is "the probe could not run", which is not an answer;
# any other non-zero is "it does not serve".
#
# Deliberately NO `[ -S "$DOCKER_SOCKET" ]` precondition, unlike the sibling. A socket
# file that exists is not a daemon that serves — measured 2026-11-22, the unit sat in
# `activating (start)` with the socket present and its backlog accepting connections
# while nothing replied for 45 minutes — and a socket that does NOT exist makes curl
# exit 7, which is the same rc=11 this script would give anyway. So the file test adds
# no state and was the reason this probe could not be driven by a harness off-box:
# with it, every scenario below answered "the daemon does not serve" for a reason that
# had nothing to do with the daemon.
daemon_serves() {
  command -v "$CURL_BIN" >/dev/null 2>&1 || return 2
  "$CURL_BIN" -s -o /dev/null --max-time "$DAEMON_SERVE_TIMEOUT" \
    --unix-socket "$DOCKER_SOCKET" http://localhost/version
}

pg_ready() {
  timeout "$EXEC_TIMEOUT" docker exec "$DB_CONTAINER" pg_isready -U erp -d diagnostic_erp -q >/dev/null 2>&1
}

redis_ready() {
  [ "$(timeout "$EXEC_TIMEOUT" docker exec "$REDIS_CONTAINER" redis-cli ping 2>/dev/null | tr -d '\r' || true)" = "PONG" ]
}

wait_for() {
  local what="$1" limit="$2" fn="$3" waited=0
  until "$fn"; do
    [ "$waited" -ge "$limit" ] && return 1
    sleep "$WAIT_STEP"; waited=$((waited + WAIT_STEP))
    printf '  … %ss waiting for %s\n' "$waited" "$what"
  done
  return 0
}

# The named volume care-db was built on. Empty means unreadable, which every
# caller treats as "not proven", never as "no volume".
db_volume() {
  di_q --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}
{{end}}{{end}}' "$DB_CONTAINER" 2>/dev/null | tr -d '\r' | grep -v '^[[:space:]]*$' | head -1
}

{
echo "==========================================================================="
echo " recover-cold-stack  run=$RUN_ID  mode=$MODE"
echo " project=$PROJECT_NAME  dir=$DEPLOY_DIR"
echo "==========================================================================="
} | tee "$LOG"

# ── Refuse to collide ────────────────────────────────────────────────────────
if [ -d "$DEPLOY_LOCK_DIR" ]; then
  printf '%s✗ REFUSED%s — a deploy holds %s (its pid: %s).\n' \
    "$BOLD" "$RED" "$DEPLOY_LOCK_DIR" "$(cat "$DEPLOY_LOCK_DIR/pid" 2>/dev/null || echo unknown)" | tee -a "$LOG"
  exit 3
fi
if ! mkdir "$COLD_LOCK_DIR" 2>/dev/null; then
  printf '%s✗ REFUSED%s — another cold-stack run holds %s (its pid: %s).\n' \
    "$BOLD" "$RED" "$COLD_LOCK_DIR" "$(cat "$COLD_LOCK_DIR/pid" 2>/dev/null || echo unknown)" | tee -a "$LOG"
  exit 3
fi
echo "$$" > "$COLD_LOCK_DIR/pid"
trap 'rm -f "$COLD_LOCK_DIR/pid"; rmdir "$COLD_LOCK_DIR" 2>/dev/null' EXIT

HOST_PORT_NO="$(host_port)"
BASE="http://127.0.0.1:${HOST_PORT_NO}"

# ── Step 1: is the desk actually dark? ───────────────────────────────────────
info "Probing the ERP through the port the desk uses ($BASE)"
hz="$(code "$BASE" /api/healthz)"
printf '  /api/healthz  → %s\n' "${hz:-no answer}" | tee -a "$LOG"
if [ "$hz" = "200" ]; then
  ok "The ERP is answering. Nothing for this script to do."
  exit 0
fi

# ── Step 2: can the daemon be asked at all? ──────────────────────────────────
daemon_probe_rc=0
daemon_serves || daemon_probe_rc=$?
if [ "$daemon_probe_rc" = 2 ]; then
  warn "No curl on this host: the daemon-serve probe could not run, so no state below is provable."
  exit 9
fi
if [ "$daemon_probe_rc" != 0 ]; then
  warn "The daemon does not serve (socket probe rc=$daemon_probe_rc), so nothing this script can do is safe."
  printf '  That is the OTHER half of the outage: every action here is a request to the daemon.\n' | tee -a "$LOG"
  printf '  Read and run, as root:\n    %s\n' \
    "${STALLED_DAEMON_SCRIPT:-$DEPLOY_DIR/recover-stalled-daemon.sh}" | tee -a "$LOG"
  exit 11
fi
info "The daemon serves — which is exactly the state the 26 Nov outage sat in for 52 minutes"

# ── Step 3: is this a reboot, or a hand-stop? ────────────────────────────────
up_seconds=""
if [ -r "$UPTIME_FILE" ]; then
  up_seconds="$(head -1 "$UPTIME_FILE" 2>/dev/null | cut -d. -f1)"
fi
case "${up_seconds:-}" in
  ''|*[!0-9]*)
    warn "Could not read $UPTIME_FILE, so the box's own age is unknown. This script will not act on an unproven reboot."
    exit 9 ;;
esac
if [ "$up_seconds" -gt "$BOOT_MAX_AGE" ]; then
  warn "The box has been up $((up_seconds / 3600)) h — outside BOOT_MAX_AGE (${BOOT_MAX_AGE}s), so this is not the post-reboot cold stack."
  printf '  The ERP is dark for some other reason, and an unattended `up` is not the answer.\n' | tee -a "$LOG"
  printf '  Read:    docker logs --tail 80 %s\n' "$API_CONTAINER" | tee -a "$LOG"
  printf '  then:    ./recover-after-daemon-restart.sh --check\n' | tee -a "$LOG"
  exit 4
fi
info "Kernel booted ${up_seconds}s ago — inside the reboot window this script exists for"

# ── Step 4: the census ───────────────────────────────────────────────────────
DOWN=""
DOWN_COUNT=0
MISSING=""
UNEXPECTED=""
for c in $ALL_CONTAINERS; do
  line="$(di --format '{{.State.Status}} {{.State.ExitCode}}' "$c")"
  if printf '%s' "$line" | grep -qi 'no such object\|error parsing\|invalid reference\|error: No such'; then
    MISSING="$MISSING $c"
    printf '  %-12s not present at all\n' "$c" | tee -a "$LOG"
    continue
  fi
  status="$(printf '%s' "$line" | awk '{print $1}')"
  exitc="$(printf '%s' "$line" | awk '{print $2}')"
  printf '  %-12s status=%s exit=%s\n' "$c" "${status:-unreadable}" "${exitc:-?}" | tee -a "$LOG"
  case "$status" in
    exited|created|dead|stopped) ;;
    running|restarting|paused|removing) continue ;;
    *)
      warn "  no readable state came back for $c. A probe that could not read is not a container that is running."
      exit 9 ;;
  esac
  DOWN="$DOWN $c"
  DOWN_COUNT=$((DOWN_COUNT + 1))
  case " $GRACEFUL_EXITS " in
    *" $exitc "*) ;;
    *) UNEXPECTED="$UNEXPECTED $c"
       printf '  %-12s exited %s — not a stop\n' "$c" "${exitc:-?}" | tee -a "$LOG" ;;
  esac
done

if [ "$DOWN_COUNT" = 0 ]; then
  warn "Every ERP container is running and the ERP is still dark, so this is NOT a cold stack."
  printf '  If /api/healthz says "db":"unreachable" while every service name resolves, that is\n' | tee -a "$LOG"
  printf '  the pinned-address drift of 26 Nov. The one honest answer:\n' | tee -a "$LOG"
  printf '    docker exec care-api pg_isready -h db -U erp -d diagnostic_erp\n' | tee -a "$LOG"
  printf '  Otherwise: ./recover-after-daemon-restart.sh --check (the DNS half), then the logs.\n' | tee -a "$LOG"
  exit 4
fi
if [ "$DOWN_COUNT" -lt "$STACK_DOWN_MIN" ]; then
  warn "$DOWN_COUNT container down ($DOWN). One stopped service is not a reboot: this starts the stack, not a service."
  printf '    docker logs --tail 60 %s\n' "$DOWN" | tee -a "$LOG"
  exit 4
fi
if [ -n "${MISSING// /}" ]; then
  warn "Not merely stopped — these do not exist:$MISSING. A recreate from compose would be needed, and that is not an unattended call."
  printf '  If that is intended, by hand: cd %s && docker compose -p %s up -d --no-deps <service>\n' \
    "$DEPLOY_DIR" "$PROJECT_NAME" | tee -a "$LOG"
  exit 14
fi
if [ -n "${UNEXPECTED// /}" ]; then
  warn "Refusing to start:$UNEXPECTED — an exit code outside ($GRACEFUL_EXITS) is a kill or a crash, not a shutdown."
  printf '  137 is the OOM killer, and restarting into the same pressure is how a loop begins. Read:\n' | tee -a "$LOG"
  for c in $UNEXPECTED; do printf '    docker logs --tail 60 %s\n' "$c" | tee -a "$LOG"; done
  exit 13
fi

info "Cold stack confirmed: $DOWN_COUNT of 4 not running after a boot ${up_seconds}s ago →$DOWN"

# ── Step 5: prove the database's volume before anything is created ──────────
DB_VOL="$(db_volume)"
if [ -z "$DB_VOL" ]; then
  warn "care-db's named data volume could not be read. Nothing started: this script will not point the clinic's database at a volume it has not seen."
  exit 14
fi
if ! timeout "$INSPECT_TIMEOUT" docker volume inspect "$DB_VOL" >/dev/null 2>&1; then
  warn "Volume $DB_VOL does not answer to inspect. Starting compose here could create a NEW empty database behind a healthy-looking tile."
  printf '  Stop, and check the array before anything else.\n' | tee -a "$LOG"
  exit 14
fi
printf '  data volume  %s — present, so the start reuses it\n' "$DB_VOL" | tee -a "$LOG"

if [ "$MODE" = "check" ]; then
  echo "" | tee -a "$LOG"
  info "This is --check, so nothing was started. The fix, in the order that works:"
  printf '    %s --fix\n' "$0" | tee -a "$LOG"
  printf '  which runs, one service at a time and gated on readiness:\n' | tee -a "$LOG"
  printf '    docker compose -p %s up -d --no-deps db      # then wait for pg_isready\n' "$PROJECT_NAME" | tee -a "$LOG"
  printf '    docker compose -p %s up -d --no-deps redis    # then wait for PONG\n' "$PROJECT_NAME" | tee -a "$LOG"
  printf '    docker compose -p %s up -d --no-deps api\n' "$PROJECT_NAME" | tee -a "$LOG"
  printf '    docker compose -p %s up -d --no-deps web\n' "$PROJECT_NAME" | tee -a "$LOG"
  exit 10
fi

# ── Step 6: start, one service at a time, gated on usefulness ────────────────
start_one() {
  local svc="$1" container="$2" limit="$3" probe="$4" out rc
  echo "" | tee -a "$LOG"
  info "Starting $svc ($container)"
  # Captured, then echoed: `if ! dc up … | tee` would read tee's status and call a
  # failed start a success.
  out="$(dc up -d --no-deps "$svc" 2>&1)"; rc=$?
  printf '%s\n' "$out" | tee -a "$LOG"
  if [ "$rc" != 0 ]; then
    printf '%s✗ %s did not start (rc=%s).%s Stopping here — Full log: %s\n' \
      "$RED" "$svc" "$rc" "$NC" "$LOG" | tee -a "$LOG"
    exit 15
  fi
  if [ -n "$probe" ] && ! wait_for "$container" "$limit" "$probe"; then
    printf '%s✗ %s started but %s never became useful within %ss.%s Stopping here — the api must not boot against a database that is not accepting connections.\n' \
      "$RED" "$svc" "$container" "$limit" "$NC" | tee -a "$LOG"
    exit 15
  fi
  ok "$container is up and answering its own readiness probe"
}

start_one "$DB_SERVICE" "$DB_CONTAINER" "$DB_READY_TIMEOUT" pg_ready
start_one "$REDIS_SERVICE" "$REDIS_CONTAINER" "$REDIS_READY_TIMEOUT" redis_ready
start_one "$API_SERVICE" "$API_CONTAINER" "$API_READY_TIMEOUT" ""
start_one "$WEB_SERVICE" "$WEB_CONTAINER" "$WEB_READY_TIMEOUT" ""

# ── Step 7: prove the desk can work, and prove it is the SAME database ──────
echo "" | tee -a "$LOG"
info "Re-reading care-db's volume after the recreate"
DB_VOL_AFTER="$(db_volume)"
if [ "$DB_VOL_AFTER" != "$DB_VOL" ]; then
  printf '%s✗ care-db changed data volume (%s → %s). STOP: the ERP may be answering against the wrong database.%s\n' \
    "$RED" "$DB_VOL" "${DB_VOL_AFTER:-unreadable}" "$NC" | tee -a "$LOG"
  printf '  Do not sign anything from this stack. Log: %s\n' "$LOG" | tee -a "$LOG"
  exit 15
fi
ok "Same volume ($DB_VOL)"

waited=0
hz=""
while [ "$waited" -lt "$ENDPOINT_TIMEOUT" ]; do
  hz="$(code "$BASE" /api/healthz 10)"
  [ "$hz" = "200" ] && break
  sleep "$WAIT_STEP"; waited=$((waited + WAIT_STEP))
  printf '  … %ss  /api/healthz → %s\n' "$waited" "${hz:-no answer}" | tee -a "$LOG"
done

echo "" | tee -a "$LOG"
if [ "$hz" = "200" ]; then
  body="$("$CURL_BIN" -s --max-time 12 "$BASE/api/health" 2>/dev/null || true)"
  ok "The ERP answers. The stack came up without an operator."
  printf '  commit=%s  artifactSha256=%s\n' \
    "$(printf '%s' "$body" | sed -n 's/.*"commit":"\([0-9a-f]*\)".*/\1/p' | head -c 12)" \
    "$(printf '%s' "$body" | sed -n 's/.*"artifactSha256":"\([0-9a-f]*\)".*/\1/p' | head -c 16)" | tee -a "$LOG"
  exit 0
fi

warn "Containers are up and /api/healthz still answers ${hz:-nothing} after ${waited}s."
printf '  If the body says "db":"unreachable" while every name resolves, the pins drifted again\n' | tee -a "$LOG"
printf '  (26 Nov). The one honest answer:\n' | tee -a "$LOG"
printf '    docker exec care-api pg_isready -h db -U erp -d diagnostic_erp\n' | tee -a "$LOG"
printf '  Full log: %s\n' "$LOG" | tee -a "$LOG"
exit 15
