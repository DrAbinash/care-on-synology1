#!/bin/bash
# =============================================================================
# CARE ERP — recover the clinic after a Docker daemon restart (Synology)
# Dr. Abinash Kumar, Care Diagnostics, Deoghar
# =============================================================================
# WHAT THIS IS
#   dockerd on this box dies on its own. Measured in /var/log/systemd.log:
#
#     2026-11-12T01:42:34+05:30  main process exited, code=exited, status=2
#     2026-11-12T01:42:53+05:30  main process exited, code=exited, status=1
#     2026-11-12T01:42:55+05:30  holdoff time over, scheduling restart
#
#   with the same shape on Nov 7 (01:48) and Nov 11 (00:04), and nobody was
#   logged in, nothing was patched and no deploy was running. systemd revives the
#   daemon in about 20 s; the clinic then finds the ERP broken in one of two ways,
#   and this script tells them apart before it touches anything.
#
#   1. WITHOUT live-restore the daemon's death stopped every container. The ERP
#      was dark until someone ran `compose up -d` — 01:42 to 08:33 on 2026-11-12.
#   2. WITH live-restore (installed 2026-11-12 09:24 IST) the containers keep
#      running, and the ERP is *still* broken: the daemon re-adopts each container
#      but drops its embedded-DNS service record. Measured 13:33 IST the same day,
#      from inside care-web, after a deliberate `systemctl restart`:
#
#        nslookup api   -> ** server can't find api: NXDOMAIN
#        nslookup db    -> ** server can't find db: NXDOMAIN
#        nslookup redis -> ** server can't find redis: NXDOMAIN
#        nslookup web   -> 192.168.144.3     (the one container that had restarted)
#
#      care-web's nginx does live lookups, so it fails with
#      "api could not be resolved (3: Host not found)" and answers 502 on /api/*
#      while /erp/ still serves 200 from disk. The desk sees the ERP open and then
#      refuse to work, and `docker ps` says everything is Up and healthy. That is
#      harder to diagnose than case 1, and it cost roughly 1.5 h because nobody had
#      a runbook: the only fix is to restart the containers so they re-register.
#
#   Orthanc is NOT in this blast radius: pacs_settings reaches it by IP
#   (172.16.1.139:8042), not by service name, so the PACS leg keeps working.
#
# WHY THE ORDER IS db, redis, api, web — AND WHY IT IS ONE AT A TIME
#   Running `compose restart db redis api` in one command brought care-api up at
#   07:50:58Z and care-db at 07:51:04Z: compose does not honour the argument
#   order. The API then ran its whole boot sequence against a Postgres that was
#   still starting, and every startup step logged `57P03 the database system is
#   starting up` — startup migrations, the PACS settings seed, the system
#   presentation templates ("signing will be refused until a presentation is
#   published"), the Hope bootstrap. None of it damaged the clinic in the end
#   (verified: care-classic is published, ledgers.is_walk_in exists) because those
#   writes are idempotent and the rows were already there. But that was luck, not
#   design. So this script restarts one service, waits until it is USEFUL, and
#   only then moves to the next.
#
# HOW IT PROTECTS THE CLINIC
#   * Read-only unless you say otherwise. The DEFAULT is --check: it probes and
#     reports and stops containers nothing else can reach. --fix is what acts.
#     That inverts deploy.sh's convention on purpose — on 2026-11-12 a live
#     `systemctl restart` was pasted by mistake into a terminal and took the ERP
#     down mid-day. A script that can restart production does not start by
#     assuming the operator meant it.
#   * It never restarts anything unless it has PROVED the failure is this one:
#     /api/healthz not OK, and a service name that does not resolve from inside
#     care-web. Unrelated outages (a crashed container, a dead database) get a
#     diagnosis and a pointer, not a blind restart.
#   * No `down`, no `-v`, no `rm`, no `--build`, no `up`. `restart` stops and
#     starts the SAME containers with the SAME images on the SAME volumes. Before
#     and after, care-db's container id and volume are compared and a mismatch
#     stops the script.
#   * It refuses to run beside a deploy (/tmp/care-deploy.lock) and beside itself
#     (/tmp/care-recover.lock), and it never prints .env.
#
# USAGE
#   Operators type a path that lives beside the checkout, not inside it, so a git
#   operation in care-on-synology1 can never delete a working runbook:
#     /volume1/docker/care-erp-github/recover-after-daemon-restart.sh            # diagnose
#     /volume1/docker/care-erp-github/recover-after-daemon-restart.sh --fix      # act
#   That path should be a symlink into this checkout, which is what makes it the
#   script THIS repository says it is — the same one-time conversion deploy.sh and
#   recover-guard.sh use (docs/CARE_ERP_DEPLOYMENT_RUNBOOK.md, "One-time
#   conversion"). A detached copy is untracked, no deploy refreshes it, and the fix
#   it applies is from whatever commit someone last copied by hand:
#     cd /volume1/docker/care-erp-github
#     ln -sfn care-on-synology1/recover-after-daemon-restart.sh recover-after-daemon-restart.sh
#     ls -l recover-after-daemon-restart.sh    # -> care-on-synology1/recover-after-daemon-restart.sh
#   Run it as the deploy user (group docker); no sudo, and it never reads .env.
#
#   The rehearsal it is meant for, after clinic close. `.State.StartedAt` is used
#   rather than `docker ps --format {{.StartedAt}}`, which prints a relative
#   string two runs of it cannot compare. The capture files go under
#   /volume1/docker/care-erp-github because /tmp/lr-before.txt is already a
#   root-owned file on this box — measured 2026-11-12: `tee: Permission denied`
#   for the deploy user, which would silently leave tonight with no baseline:
#     L=/volume1/docker/care-erp-github/lr-20261112
#     docker inspect -f '{{.Name}} {{.State.StartedAt}}' care-api care-db care-web care-redis > "$L-before.txt"
#     systemctl restart pkg-ContainerManager-dockerd.service   # 18-33 min of silence is normal; do not Ctrl-C
#     /volume1/docker/care-erp-github/recover-after-daemon-restart.sh          # should now REPORT the DNS loss
#     /volume1/docker/care-erp-github/recover-after-daemon-restart.sh --fix    # should repair it
#     docker inspect -f '{{.Name}} {{.State.StartedAt}}' care-api care-db care-web care-redis > "$L-after.txt"
#     diff "$L-before.txt" "$L-after.txt" && echo "live-restore held: no container restarted"
#   Containers surviving with their ORIGINAL StartedAt proves live-restore; the
#   script going from "aliases missing" to "all endpoints 200" proves the recovery.
#   Exit 11 is a different fault: the daemon does not serve, so nothing here can
#   run. Inside the 18-33 min load bound that means wait and re-run in a few
#   minutes; past the bound it means the unit needs restarting, which is
#   recover-stalled-daemon.sh's job and not this one's. Exit 9 means the DNS probe
#   itself could not run — read its raw output, do not restart on a guess.
#
# EXIT CODES — these are an interface, because an unattended variant would read
#   them:  0 healthy or recovered · 2 unknown argument · 3 refused, a deploy holds
#   the lock · 4 this is NOT the DNS defect (so nothing was restarted) · 5 a service
#   did not restart · 6 it restarted but never became useful · 7 care-db changed
#   identity or volume · 8 the ERP never answered within the bound · 9 the DNS probe
#   itself could not run, so this script refuses to guess · 10 the defect IS present
#   and --check withheld the fix (run with --fix, or let the operator decide) ·
#   11 the daemon does not serve at all, which is the half of this family this
#   script cannot repair: it names recover-stalled-daemon.sh and gets out of the
#   way, releasing the lock instead of sitting on it. Added 2026-11-22, because
#   every code above 3 describes a script that reached a verdict, and the two
#   outages in this family (04:03 on 2026-11-18, 01:36 on 2026-11-22) produced no
#   verdict at all — the script hung inside the dead CLI holding /tmp/
#   care-recover.lock, and the watchdog ticks behind it each refused to run.
#
#   Note the daemon's own readiness: /var/log/packages/ContainerManager.log
#   documents a known-good start going "start daemon.." 01:25:28 -> "daemon is
#   ready" 01:43:44, which is 17 m 54 s. A `systemctl restart` on
#   pkg-ContainerManager-dockerd.service sits silent that long and leaves the
#   unit in `activating (start)`; that is the daemon loading 36 containers, not a
#   hang, and MainPID plus HTTP probes are what answer whether it is healthy.
#   Measured again the same day, and longer: the 11:32:46 restart did not let the
#   unit report `active` until 12:05:50 — 33 m 04 s — while the daemon was
#   already serving requests. So expect 18–33 minutes of silence, and never judge
#   the daemon by the client returning or by ActiveState alone. During this
#   morning's outage that misread nearly caused a second all-container stop.
# =============================================================================

set -euo pipefail

# ssh on Synology starts a non-login shell whose PATH has no /usr/local/bin, so
# `docker` is simply absent and a probe would conclude the containers do not
# exist. Append, never prepend: see production-script-path-prepend-silently-
# defeats-stub-harness — a PATH that puts system dirs first silently disables any
# harness that stubs docker on PATH.
PATH="${PATH:-}:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export PATH

# ── Configuration ────────────────────────────────────────────────────────────
DEPLOY_DIR="${DEPLOY_DIR:-/volume1/docker/care-erp-github/care-on-synology1}"
PROJECT_NAME="${PROJECT_NAME:-care-erp-github}"
LOG_DIR="${LOG_DIR:-/volume1/docker/care-deploy-logs}"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)"

DB_SERVICE="db";      DB_CONTAINER="care-db"
REDIS_SERVICE="redis"; REDIS_CONTAINER="care-redis"
API_SERVICE="api";     API_CONTAINER="care-api"
WEB_SERVICE="web";     WEB_CONTAINER="care-web"

# Where the locks live. They are machine-global by default so that two runs of
# this script cannot overlap and so a deploy can refuse to start beside a
# recovery — but they can be pointed elsewhere, which is what lets the test
# for the escalation path run without touching the locks a real deploy uses.
DEPLOY_LOCK_DIR="${DEPLOY_LOCK_DIR:-/tmp/care-deploy.lock}"
RECOVER_LOCK_DIR="${RECOVER_LOCK_DIR:-/tmp/care-recover.lock}"

# Where the escalation script really is.
#
# The message printed when the daemon does not serve has to name a path an
# operator can paste, and it named /volume1/docker/care-erp-github/recover-
# stalled-daemon.sh — a file that does not exist on this box. This script is
# reached through a SYMLINK at the project root, while the escalation script
# sits beside it in the checkout (.../care-on-synology1/). During the outage of
# 2026-11-22 the operator who read the guard was sent to "No such file or
# directory" while the clinic was down.
#
# So resolve it instead of guessing: read the physical path of THIS script
# (readlink -f follows the symlink), look beside it, and only then fall back
# to the project root and the historical path.
SELF_PATH="$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")"
SELF_DIR="$(CDPATH= cd -- "$(dirname -- "$SELF_PATH")" 2>/dev/null && pwd -P)" || SELF_DIR=""
STALLED_DAEMON_PATH=""
for cand in \
  "${STALLED_DAEMON_SCRIPT:-}" \
  "${SELF_DIR:-/nonexistent}/recover-stalled-daemon.sh" \
  "/volume1/docker/care-erp-github/care-on-synology1/recover-stalled-daemon.sh" \
  "/volume1/docker/care-erp-github/recover-stalled-daemon.sh"; do
  [ -n "$cand" ] || continue
  if [ -f "$cand" ]; then STALLED_DAEMON_PATH="$cand"; break; fi
done
[ -n "$STALLED_DAEMON_PATH" ] || STALLED_DAEMON_PATH="${SELF_DIR:-/volume1/docker/care-erp-github}/recover-stalled-daemon.sh"

# How long each wait may take. The API needs the startup-migration window,
# measured at 176 s on 2026-11-12 — which is why the endpoint probes below LOOP
# instead of sampling once.
#
# DB was 120 s on the assumption that Postgres recovery is seconds. On this box it
# is not always: a btrfs "commit trans" of 105,592 ms was measured on 2026-11-18,
# the same morning the guard gave up on care-db at rc=6. A single long commit sat
# inside that 120 s budget, so the guard declared the database unrecoverable,
# re-started nothing further, and disarmed itself. 300 s puts the wait outside the
# measured commit high-water instead of underneath it.
DB_READY_TIMEOUT="${DB_READY_TIMEOUT:-300}"
REDIS_READY_TIMEOUT="${REDIS_READY_TIMEOUT:-60}"
API_READY_TIMEOUT="${API_READY_TIMEOUT:-300}"
ENDPOINT_TIMEOUT="${ENDPOINT_TIMEOUT:-300}"

BOLD=$'\033[1m'; RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; NC=$'\033[0m'
info() { printf '%s▶%s %s\n' "$BOLD" "$NC" "$*"; }
ok()   { printf '%s✓%s %s\n' "$GREEN" "$NC" "$*"; }
warn() { printf '%s!%s %s\n' "$YELLOW" "$NC" "$*"; }

# ── Arguments ────────────────────────────────────────────────────────────────
MODE="check"
while [ $# -gt 0 ]; do
  case "$1" in
    --fix|--recover) MODE="fix" ;;
    --check|--dry-run) MODE="check" ;;
    -h|--help) sed -n '2,60p' "$0"; exit 0 ;;
    *) printf '%sUnknown argument %s%s (this script takes --check or --fix).\n' "$RED" "$1" "$NC" >&2; exit 2 ;;
  esac
  shift
done

mkdir -p "$LOG_DIR" 2>/dev/null || { LOG_DIR="${TMPDIR:-/tmp}/care-recover-logs"; mkdir -p "$LOG_DIR"; }
LOG="${LOG_DIR}/recover-${RUN_ID}.log"

dc() { (cd "$DEPLOY_DIR" && docker compose -p "$PROJECT_NAME" "$@"); }

# Read exactly one key out of .env; never print the file, which holds secrets.
host_port() {
  local p=""
  [ -f "$DEPLOY_DIR/.env" ] && p="$(sed -n 's/^HOST_PORT=//p' "$DEPLOY_DIR/.env" | tail -1 | tr -d '[:space:]')"
  printf '%s' "${p:-8888}"
}

code() { curl -s -o /dev/null -w '%{http_code}' --max-time "${3:-10}" "$1$2" || true; }

# One timed `docker inspect`. There is no such thing as a safe untimed call to
# this daemon: measured on 2026-11-22 the unit sat in `activating (start)` with
# the socket file present and its backlog accepting connections, and NOTHING the
# daemon is asked ever returns — `docker inspect` blocked for the whole 45-minute
# outage, so this script printed "▶ Diagnosing" at 01:40 and never printed
# again, while holding /tmp/care-recover.lock and locking every later scheduled
# tick out of doing anything at all. rc=124 is `timeout` firing, which is an
# ANSWER; blocking forever is not.
di() { timeout "${DOCKER_INSPECT_TIMEOUT:-15}" docker inspect "$@" 2>&1; }

# The same call where an empty answer is a legitimate outcome, because these
# four feed a before/after comparison and a timeout message inside the value
# would read as "care-db changed identity" — a data-loss alarm raised by the
# probe, not by the database. Still bounded: `|| true` does not survive a hang.
di_q() { timeout "${DOCKER_INSPECT_TIMEOUT:-15}" docker inspect "$@" 2>/dev/null || true; }

# Does the daemon's HTTP layer serve? Asked over the socket, not over the CLI,
# because the CLI is exactly the thing that hangs, and because `curl --max-time`
# cannot be swallowed by a wedged daemon the way a client that waits on a reply
# can. rc=0 is the only "yes"; 7 is "no socket to connect to", 28 is "connected,
# zero bytes back inside the timeout" — the measured signature of this fault.
daemon_serves() {
  [ -S "${DOCKER_SOCKET:-/var/run/docker.sock}" ] || return 1
  command -v curl >/dev/null 2>&1 || return 2
  curl -s -o /dev/null --max-time "${DAEMON_SERVE_TIMEOUT:-10}" \
    --unix-socket "${DOCKER_SOCKET:-/var/run/docker.sock}" \
    http://localhost/version
}

# The daemon's re-adoption is only observable through the names the app dials.
# Three answers, not two: a probe that could not run must never be read as
# "resolves", because "nothing is missing" is what unlocks the restart path.
# The state and the probe's own first line come back on one tab-separated
# channel — a variable set inside this function could never reach the caller,
# because the caller runs it in a command substitution.
alias_state() {
  local out rc=0 first
  out="$(timeout 12 docker exec "$WEB_CONTAINER" nslookup "$1" 2>&1)" || rc=$?
  first="$(printf '%s' "$out" | head -1)"
  case "$out" in
    *NXDOMAIN*|*"can't find"*|*SERVFAIL*)
      printf 'missing\t%s\n' "$first"; return 0 ;;
  esac
  if [ "$rc" = 0 ]; then
    printf 'ok\t%s\n' "$first"
  else
    printf 'dead\t%s (docker exec rc=%s)\n' "${first:-no output}" "$rc"
  fi
}

pg_ready() {
  timeout 12 docker exec "$DB_CONTAINER" pg_isready -U erp -d diagnostic_erp -q >/dev/null 2>&1
}

redis_ready() {
  [ "$(timeout 12 docker exec "$REDIS_CONTAINER" redis-cli ping 2>/dev/null | tr -d '\r' || true)" = "PONG" ]
}

wait_for() {
  local what="$1" limit="$2" fn="$3" waited=0
  until "$fn"; do
    if [ "$waited" -ge "$limit" ]; then return 1; fi
    sleep 3; waited=$((waited + 3)); printf '  … %ss waiting for %s\n' "$waited" "$what"
  done
  return 0
}

# ── Refuse to collide with a running deploy ──────────────────────────────────
if [ -d "$DEPLOY_LOCK_DIR" ]; then
  printf '%s✗ REFUSED%s — a deploy holds %s (its pid: %s).\n' \
    "$BOLD" "$RED" "$DEPLOY_LOCK_DIR" "$(cat "$DEPLOY_LOCK_DIR/pid" 2>/dev/null || echo unknown)"
  printf '  Wait for it, or if it is stale: rm -f %s/pid && rmdir %s\n\n' \
    "$DEPLOY_LOCK_DIR" "$DEPLOY_LOCK_DIR"
  exit 3
fi
# The holder writes its pid INSIDE the directory, so `rmdir` alone can never work.
if ! mkdir "$RECOVER_LOCK_DIR" 2>/dev/null; then
  printf '%s✗ REFUSED%s — another recovery holds %s (its pid: %s).\n' \
    "$BOLD" "$RED" "$RECOVER_LOCK_DIR" "$(cat "$RECOVER_LOCK_DIR/pid" 2>/dev/null || echo unknown)"
  printf '  If it is stale: rm -f %s/pid && rmdir %s\n\n' \
    "$RECOVER_LOCK_DIR" "$RECOVER_LOCK_DIR"
  exit 3
fi
echo "$$" > "$RECOVER_LOCK_DIR/pid"
trap 'rm -f "$RECOVER_LOCK_DIR/pid"; rmdir "$RECOVER_LOCK_DIR" 2>/dev/null' EXIT

{
echo "==========================================================================="
echo " recover-after-daemon-restart  run=$RUN_ID  mode=$MODE"
# DSM's systemctl has no --value (measured 2026-11-12: "systemctl: unrecognized
# option '--value'", rc 1), which is how the first live run printed MainPID=?.
# The key=value form works as abinash, and NRestarts does not exist here at all.
echo " daemon: $(systemctl show pkg-ContainerManager-dockerd.service \
        -p MainPID -p ExecMainStartTimestamp -p ExecMainStatus -p Result 2>&1 | tr '\n' ' ')"
echo "==========================================================================="
} | tee "$LOG"

HOST_PORT_NO="$(host_port)"
BASE="http://127.0.0.1:${HOST_PORT_NO}"

# ── Step 1: is the clinic broken at all? ─────────────────────────────────────
echo "" | tee -a "$LOG"
info "Probing the ERP through the port the desk uses ($BASE)"
hz="$(code "$BASE" /api/healthz 15)"
printf '  /api/healthz  → %s\n' "${hz:-no answer}" | tee -a "$LOG"
if [ "$hz" = "200" ]; then
  body="$(curl -s --max-time 12 "$BASE/api/health" || true)"
  ok "The ERP is answering. Nothing for this script to do."
  printf '  commit=%s  artifactSha256=%s\n' \
    "$(printf '%s' "$body" | sed -n 's/.*"commit":"\([0-9a-f]*\)".*/\1/p' | head -c 12)" \
    "$(printf '%s' "$body" | sed -n 's/.*"artifactSha256":"\([0-9a-f]*\)".*/\1/p' | head -c 16)" | tee -a "$LOG"
  exit 0
fi

# ── Step 2: prove WHY before restarting anything ─────────────────────────────
echo "" | tee -a "$LOG"

# Asked FIRST, and it is the question that decides whether this script can do
# anything at all: every action below — inspect, exec, logs, compose restart —
# is a request to the daemon, so a daemon that is not serving makes this script
# a hang, not a repair. Tonight's fault (2026-11-22, 01:36:42 IST: dockerd
# restarted itself and never finished starting) is that case, and it is the
# other half of the family this script only covers half of. The escalation for
# it lives in recover-stalled-daemon.sh, which is the only script in the family
# whose one action does NOT go through the daemon.
daemon_probe_rc=0
daemon_serves || daemon_probe_rc=$?
# rc=2 means the PROBE could not run (no curl on this host), and a probe that
# could not run must never be read as an answer — not in the reassuring
# direction and not in this one. Only a real "does not serve" (0 expected, got
# 1 or curl's own 7/28) stops the script here.
if [ "$daemon_probe_rc" = 2 ]; then
  warn "No curl on this host: the daemon-serve probe could not run, continuing on the old path."
elif [ "$daemon_probe_rc" != 0 ]; then
  warn "The daemon does not serve (socket probe rc=$daemon_probe_rc), so nothing this script can do is safe."
  printf '  This is the FIRST half of the outage, not the DNS half this script repairs:\n' | tee -a "$LOG"
  printf '  the containers are still running (live-restore) but service names do not resolve,\n' | tee -a "$LOG"
  printf '  and the docker CLI will block rather than answer.\n' | tee -a "$LOG"
  printf '  Do not run this script. Read and run:\n' | tee -a "$LOG"
  printf '    %s\n' "$STALLED_DAEMON_PATH" | tee -a "$LOG"
  printf '  which measures how long THIS MainPID has been failing to finish starting against the\n' | tee -a "$LOG"
  printf '  measured 18-33 min load bound, and only then restarts the unit — as root.\n' | tee -a "$LOG"
  printf '  Exiting BEFORE the container loop is the point: the untimed inspect on the next\n' | tee -a "$LOG"
  printf '  line is what silences a watchdog for the length of an outage.\n' | tee -a "$LOG"
  exit 11
fi
info "Diagnosing — containers first, then the service names the app dials"
for c in "$WEB_CONTAINER" "$API_CONTAINER" "$DB_CONTAINER" "$REDIS_CONTAINER"; do
  printf '  %-12s %s\n' "$c" "$(di --format '{{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} started={{.State.StartedAt}} restarts={{.RestartCount}}' "$c")" | tee -a "$LOG"
done

MISSING=""
UNKNOWN=""
for n in api db redis web; do
  resp="$(alias_state "$n")"
  st="${resp%%$'\t'*}"
  raw="${resp#*$'\t'}"
  case "$st" in
    missing)
      MISSING="$MISSING $n"
      printf '  %-6s → NXDOMAIN (endpoint not registered)\n' "$n" | tee -a "$LOG" ;;
    ok)
      printf '  %-6s → resolves\n' "$n" | tee -a "$LOG" ;;
    *)
      UNKNOWN="$UNKNOWN $n"
      printf '  %-6s → PROBE DID NOT RUN: %s\n' "$n" "$raw" | tee -a "$LOG" ;;
  esac
done
nginx_reason="$(timeout 15 docker logs --since 15m "$WEB_CONTAINER" 2>&1 | grep -c 'could not be resolved' || true)"
printf '  nginx "could not be resolved" lines in the last 15 min: %s\n' "$nginx_reason" | tee -a "$LOG"

if [ -n "${UNKNOWN// /}" ]; then
  warn "Could not read the DNS state for:$UNKNOWN — nslookup did not answer from inside $WEB_CONTAINER."
  printf '  This script will not restart the clinic on a guess. Read the raw output above;\n' | tee -a "$LOG"
  printf '  if %s itself is down, that is a different outage:  docker logs --tail 60 %s\n' "$WEB_CONTAINER" "$WEB_CONTAINER" | tee -a "$LOG"
  exit 9
fi

if [ -z "${MISSING// /}" ]; then
  warn "No service name is missing, so this is NOT the live-restore DNS defect."
  printf '  Do not let this script restart services blind. Read:\n' | tee -a "$LOG"
  printf '    docker logs --tail 80 %s\n    docker logs --tail 40 %s\n' "$API_CONTAINER" "$DB_CONTAINER" | tee -a "$LOG"
  printf '  and if the database is the fault, stop and call the owner.\n' | tee -a "$LOG"
  exit 4
fi

if [ "$MODE" = "check" ]; then
  echo "" | tee -a "$LOG"
  info "This is --check, so nothing was restarted. The fix, in the order that works:"
  printf '    %s --fix\n' "$0" | tee -a "$LOG"
  printf '  or by hand, ONE AT A TIME, waiting between each: docker compose -p %s restart db\n' "$PROJECT_NAME" | tee -a "$LOG"
  printf '  (a single \`restart db redis api\` starts the api before Postgres accepts connections)\n' | tee -a "$LOG"
  exit 10
fi

# ── Step 3: recover, one service at a time, gated on usefulness ──────────────
DB_ID_BEFORE="$(di_q --format '{{.Id}}' "$DB_CONTAINER")"
DB_VOL_BEFORE="$(di_q --format '{{range .Mounts}}{{.Name}} {{end}}' "$DB_CONTAINER")"
[ -n "$DB_ID_BEFORE" ] || warn "care-db identity could not be read BEFORE the repair, so the after-comparison below cannot prove it was not recreated."

restart_one() {
  local svc="$1" container="$2" limit="$3" probe="$4"
  echo "" | tee -a "$LOG"
  info "Restarting $svc ($container) — it re-registers its DNS endpoint"
  if ! dc restart "$svc" 2>&1 | tee -a "$LOG"; then
    printf '%s✗ %s did not restart.%s Full log: %s\n' "$RED" "$svc" "$NC" "$LOG" | tee -a "$LOG"
    exit 5
  fi
  if [ -n "$probe" ] && ! wait_for "$container" "$limit" "$probe"; then
    printf '%s✗ %s restarted but %s never became useful within %ss.%s Stopping here — restarting more containers on a broken database only compounds it.\n' \
      "$RED" "$svc" "$container" "$limit" "$NC" | tee -a "$LOG"
    exit 6
  fi
  ok "$container is up and answering its own readiness probe"
}

# db first: every later service dials it.
restart_one "$DB_SERVICE" "$DB_CONTAINER" "$DB_READY_TIMEOUT" pg_ready
restart_one "$REDIS_SERVICE" "$REDIS_CONTAINER" "$REDIS_READY_TIMEOUT" redis_ready
restart_one "$API_SERVICE" "$API_CONTAINER" "$API_READY_TIMEOUT" ""
# web only if its own alias is gone; nginx already resolves what exists.
case " $MISSING " in
  *" $WEB_SERVICE "*) restart_one "$WEB_SERVICE" "$WEB_CONTAINER" 120 "" ;;
  *) echo "" | tee -a "$LOG"; info "Skipping $WEB_SERVICE — its endpoint already resolved, and restarting nginx would drop the desk's page for nothing" ;;
esac

# care-db must be the same container on the same volume: a `restart` never
# recreates, and if that proof fails something else has already gone wrong.
DB_ID_AFTER="$(di_q --format '{{.Id}}' "$DB_CONTAINER")"
DB_VOL_AFTER="$(di_q --format '{{range .Mounts}}{{.Name}} {{end}}' "$DB_CONTAINER")"
if [ "$DB_ID_BEFORE" != "$DB_ID_AFTER" ] || [ "$DB_VOL_BEFORE" != "$DB_VOL_AFTER" ]; then
  printf '\n%s✗ STOP%s — care-db changed identity or volume (%s/%s → %s/%s). This script never recreates the database; find out what did before the clinic writes another report.\n' \
    "$BOLD" "$RED" "$DB_ID_BEFORE" "$DB_VOL_BEFORE" "$DB_ID_AFTER" "$DB_VOL_AFTER" | tee -a "$LOG"
  exit 7
fi
ok "care-db is the same container on the same volume (id ${DB_ID_AFTER:0:12})"

# ── Step 4: prove the desk can work, by looping not sampling ─────────────────
echo "" | tee -a "$LOG"
info "Waiting for the ERP to answer for real (up to ${ENDPOINT_TIMEOUT}s — /api/healthz stays 503 through startup migrations)"
waited=0
while [ "$(code "$BASE" /api/healthz 15)" != "200" ]; do
  if [ "$waited" -ge "$ENDPOINT_TIMEOUT" ]; then
    printf '%s✗ %s/api/healthz never returned 200 within %ss.%s\n  Read: docker logs --tail 100 %s\n  Full log: %s\n' \
      "$RED" "$BASE" "$ENDPOINT_TIMEOUT" "$NC" "$API_CONTAINER" "$LOG" | tee -a "$LOG"
    exit 8
  fi
  sleep 5; waited=$((waited + 5)); printf '  … %ss  healthz=%s\n' "$waited" "$(code "$BASE" /api/healthz 15)" | tee -a "$LOG"
done
ok "/api/healthz 200 after ${waited}s — nginx reaches care-api and care-api reaches care-db"

for p in /nginx-health /erp/ /erp/radiology /api/health/schema /api/portal/settings; do
  printf '  %-22s → %s\n' "$p" "$(code "$BASE" "$p" 15)" | tee -a "$LOG"
done

echo "" | tee -a "$LOG"
info "Remaining checks this script cannot do for you"
printf '  PACS is reached by IP, so it is not affected — but confirm at a desk:\n' | tee -a "$LOG"
printf '    staff login, open one study in OHIF, sign one report (signing needs a published presentation)\n' | tee -a "$LOG"
printf '  Orthanc itself:  curl -s -o /dev/null -w "%%{http_code}\\n" http://127.0.0.1:8042/system\n' | tee -a "$LOG"

echo "" | tee -a "$LOG"
ok "Recovery complete. Full log: $LOG"
