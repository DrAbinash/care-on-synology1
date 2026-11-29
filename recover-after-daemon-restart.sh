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
#   THE PACS WAS EXCLUDED FROM THIS BLAST RADIUS ON A WRONG BASIS, AND IS NOW
#   COVERED. The paragraph removed here read "Orthanc is NOT in this blast
#   radius: pacs_settings reaches it by IP (172.16.1.139:8042), not by service
#   name, so the PACS leg keeps working". It reasoned from ONE file — how the
#   ERP dials Orthanc — while the damage was in another: the viewer's own nginx
#   resolved Orthanc by service name for /dicom-web and /wado. Measured in
#   care-ohif's logs on this box: 666 "could not be resolved" lines in one
#   15-minute window and 590 in another, every one of them a 502 on a study the
#   desk had just opened. care-pacs PR #42 replaced that upstream with a literal
#   address, which is why the 2026-11-22 outage is the first in this family
#   where the PACS lost nothing while the ERP lost about 56 minutes of billing-
#   desk time. Three PACS sidecars still dial Orthanc by container name
#   (ORTHANC_URL defaults to http://care-orthanc:8042 in orthanc-puller,
#   care-erp-sync and orthanc-retention), so the daemon's lost DNS is still
#   their fault to take. Nothing below is concluded from a config file any more:
#   the PACS leg is PROBED through the viewer's own /dicom-web path, because
#   Orthanc answering on its own socket says nothing about the route the viewer
#   uses to reach it.
#
#   HOPE IS THE THIRD STACK ON THIS DAEMON, AND SINCE 2026-11-29 IT IS ON THE
#   SAME SELF-HEAL LIST. It got here the hard way. dockerd restarted itself at
#   01:00:09 IST that morning (load 557, ping_rc=28) and again at 01:45; both
#   HOPE containers survived under live-restore, and the app lost the compose
#   service alias for the database it dials by name. The desk opened and reported
#   its own database unreachable, and nothing repaired it — not because the repair
#   was hard, but because HOPE was on no list this script read. The one action
#   that fixed it took 20 seconds:
#
#     docker exec hope_hospital_app getent hosts postgres   -> rc=2 (not found)
#     docker exec hope_hospital_db  getent hosts hope_hospital_app -> 192.168.64.4
#     docker restart -t 20 hope_hospital_db                 -> alias resolves, 200
#
#   The reverse direction resolving while the forward one does not is the same
#   signature as case 2 above: the alias belongs to the container that was
#   adopted last, so the DB is what gets restarted, not the app. The patient
#   count was 11 before and 11 after and restarts=0, which is why this leg uses
#   `docker restart` on a container name rather than `compose restart`: the
#   recorded route to an empty hope_pgdata is a compose run under a project name
#   that does not match the volume's label, and a recovery script has no business
#   guessing a project label at 2 a.m. See 3c below.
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
#   run. Inside the load bound that means wait and re-run in a few minutes — the
#   bound is 4,500 s, because an unattended crash start was measured at
#   41 m 45 s, 61 m 15 s and 64 m 19 s on 2026-11-22 and 18-33 min is only what
#   a DELIBERATE restart takes. Past the bound it means the unit needs
#   restarting, which is recover-stalled-daemon.sh's job and not this one's.
#   Exit 9 means the DNS probe itself could not run — read its raw output, do
#   not restart on a guess.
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
#   care-recover.lock, and the watchdog ticks behind it each refused to run ·
#   12 the ERP half recovered but the PACS viewer leg did not — or care-pacs is
#   deployed here and its viewer container is not running at all, which is a
#   second door the desk cannot open and this script cannot bring up.
#   It is NOT in the guard's disarm set (5-8) on purpose: the desk's billing is
#   already back, and disarming the ERP guard because a radiology viewer would
#   not load is how a real DNS fault later goes unrepaired. It is not 0 either,
#   because since 2026-11-22 this script's own header knows the PACS is in this
#   blast radius.
#   A person has to look; nothing more is restarted for it. And inside the
#   clinic window (IST 08:00–18:00, the ERP's own peak window, reused not
#   re-declared) the imaging restart is HELD even in --fix, so an unattended tick
#   cannot stop Orthanc while a console is mid-push: exit 12 prints the one
#   command that does it by hand. Off-hours ticks keep the automatic repair and
#   its cooldown. See clinic_peak_now().
#
#   Note the daemon's own readiness: /var/log/packages/ContainerManager.log
#   documents a known-good start going "start daemon.." 01:25:28 -> "daemon is
#   ready" 01:43:44, which is 17 m 54 s. A `systemctl restart` on
#   pkg-ContainerManager-dockerd.service sits silent that long and leaves the
#   unit in `activating (start)`; that is the daemon loading 36 containers, not a
#   hang, and MainPID plus HTTP probes are what answer whether it is healthy.
#   Measured again the same day, and longer: the 11:32:46 restart did not let the
#   unit report `active` until 12:05:50 — 33 m 04 s — while the daemon was
#   already serving requests. So expect 18–33 minutes of silence for a restart
#   somebody asked for, and never judge the daemon by the client returning or by
#   ActiveState alone. During this morning's outage that misread nearly caused a
#   second all-container stop. The unattended starts are the longer half of the
#   same measurement, and they are the ones that set the escalation bound:
#   /var/log/systemd.log on 2026-11-22 records three daemon deaths finishing
#   41 m 45 s, 61 m 15 s (01:36:42 -> 02:37:57) and 64 m 19 s after they started.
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

# The imaging stack is a SEPARATE compose project on the SAME daemon, so the
# same daemon restart that drops the ERP's service records drops its peers.
# Nothing here needs care-pacs to be installed: every PACS leg below is gated
# on pacs_installed(), and a box without it behaves exactly as it did before.
#
# The names are the compose SERVICE names in care-pacs' docker-compose.yml
# (project name `care-pacs`, deployed at /volume1/docker/care-pacs) and the
# container_names they produce. `orthanc` comes before `ohif` because ohif
# declares depends_on: [orthanc] — the same dependency order that puts db
# before api in the ERP half, and for the same reason.
PACS_DEPLOY_DIR="${PACS_DEPLOY_DIR:-/volume1/docker/care-pacs}"
PACS_PROJECT_NAME="${PACS_PROJECT_NAME:-care-pacs}"
PACS_ORTHANC_SERVICE="orthanc"; PACS_ORTHANC_CONTAINER="care-orthanc"
PACS_SYNC_SERVICE="care-erp-sync"; PACS_SYNC_CONTAINER="care-erp-sync"
PACS_VIEWER_SERVICE="ohif";      PACS_VIEWER_CONTAINER="care-ohif"
# The viewer's published port: OHIF is what the radiologist opens, and its own
# nginx is the thing that used to resolve Orthanc by name.
PACS_VIEWER_PORT="${PACS_VIEWER_PORT:-3010}"
# Orthanc's own published API port. Used ONLY to tell "Orthanc is not there"
# apart from "the viewer cannot reach it" — never as proof the PACS works.
PACS_ORTHANC_PORT="${PACS_ORTHANC_PORT:-8042}"
PACS_READY_TIMEOUT="${PACS_READY_TIMEOUT:-180}"
# At most one imaging restart per window, stamped in the log directory. Needed
# because the PACS half deliberately does not exit with the ERP's disarm codes
# (5-8), so without a cooldown a viewer that stays broken after its Orthanc was
# restarted would have Orthanc restarted again on the next 5-minute tick, and
# the next, forever — the restart loop recover-stalled-daemon.sh documents for
# the daemon would simply move to the imaging stack.
PACS_RESTART_COOLDOWN_S="${PACS_RESTART_COOLDOWN_S:-3600}"
# This cooldown is the SECOND gate, not the first: inside clinic hours the imaging
# restart is held whatever the stamp says. See clinic_peak_now() below, which
# reuses the ERP's own CLINIC_PEAK_HOURS_START/_END window rather than a new one.
# The desk-visible DICOMweb leg. Queried with limit=1 so it costs one study
# summary and no patient payload, and it is the SAME URL care-pacs' own
# ohif healthcheck uses — asking /dicom-web/studies through the viewer proves
# nginx reached Orthanc, which asking Orthanc's own :8042/system cannot.
PACS_PROBE_PATH="/dicom-web/studies?limit=1"

# ── The HOPE leg ─────────────────────────────────────────────────────────────
# A third compose project on the same daemon, deployed out of
# /volume1/docker/hope-erp-github/hope with container_names that do NOT carry
# the ERP's care- prefix. Nothing here needs HOPE to be installed: every leg
# below is gated on hope_declared(), and a box without it behaves exactly as it
# did before this block existed.
#
# The name the app dials is the compose SERVICE name `postgres`, not the
# container name — hope/docker-compose.yml says so in its own comment, because
# it resolves only while both containers share hope_erp_network. That is the
# record the daemon dropped on 2026-11-29, so it is the record probed here.
#
# Overridable for one reason: it is the seam a test pins to prove the repair
# branch runs without waiting for a real daemon crash. Nothing in production
# sets it, and the value on this box is `postgres`.
HOPE_DEPLOY_DIR="${HOPE_DEPLOY_DIR:-/volume1/docker/hope-erp-github/hope}"
HOPE_DB_CONTAINER="hope_hospital_db"
HOPE_APP_CONTAINER="hope_hospital_app"
HOPE_DB_SERVICE="${HOPE_DB_SERVICE:-postgres}"
# The app's published port — resolved from HOPE's .env in Step 1 below, because
# the container itself listens on 5000 and only the mapping is a per-box choice.
# /api/health is the door that reports the database, so it is the door that
# proves the repair — 200 when the app reaches postgres, 503 with "unreachable"
# in the body when it does not. Measured both ways on 2026-11-29.
HOPE_APP_PORT="${HOPE_APP_PORT:-}"
HOPE_PROBE_PATH="${HOPE_PROBE_PATH:-/api/health}"
HOPE_READY_TIMEOUT="${HOPE_READY_TIMEOUT:-150}"
# At most one HOPE database restart per window, stamped beside the PACS one.
# Same reason: a desk that stays down after its database was restarted is not
# fixed by a second restart, and a tick every five minutes would bounce the
# billing database all night.
HOPE_RESTART_COOLDOWN_S="${HOPE_RESTART_COOLDOWN_S:-3600}"
HOPE_STAMP_NAME="recover-last-hope-restart"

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

# The same thing for the imaging project. It is a DIFFERENT compose file in a
# DIFFERENT directory with a DIFFERENT project name, and the ERP's DEPLOY_DIR
# must never be used for it — `compose -p care-pacs restart orthanc` run from
# the ERP checkout would address a service that does not exist there.
dc_pacs() { (cd "$PACS_DEPLOY_DIR" && docker compose -p "$PACS_PROJECT_NAME" "$@"); }

# Is the imaging stack deployed here? Split in two because the two halves are
# asked for different reasons: the compose file says whether this box has an
# imaging leg at all, and the container check says whether that leg can be
# probed today. The second is a daemon call, so it is timed like di() is — an
# untimed inspect of a loading dockerd is the hang that held
# /tmp/care-recover.lock for the whole of 2026-11-22. Its answer is a read-only
# one, and deliberately the weakest in this script: a "no" only ever SKIPS the
# viewer probe, it never restarts a container, so a timeout that cannot be told
# apart from a stack that was never brought up costs a probe rather than
# bouncing the imaging stack. Step 1 defers the verdict it would produce to the
# far side of the daemon-serve gate, where the two can be told apart.
pacs_declared() { [ -f "$PACS_DEPLOY_DIR/docker-compose.yml" ]; }

pacs_running() {
  timeout "${DOCKER_INSPECT_TIMEOUT:-15}" docker inspect -f '{{.State.Status}}' \
    "$PACS_VIEWER_CONTAINER" >/dev/null 2>&1 || return 1
  return 0
}

# Read exactly one key out of .env; never print the file, which holds secrets.
host_port() {
  local p=""
  [ -f "$DEPLOY_DIR/.env" ] && p="$(sed -n 's/^HOST_PORT=//p' "$DEPLOY_DIR/.env" | tail -1 | tr -d '[:space:]')"
  printf '%s' "${p:-8888}"
}

# HOPE publishes its app on APP_PORT (7080 on this box), and that key is in
# HOPE's own .env, not the ERP's. Read it the same way rather than trusting the
# default: if the desk is ever republished on another port, a hardcoded probe
# would report HOPE down forever and the guard would chase a defect that does not
# exist. Precedence is operator override, then HOPE's .env, then this box. An
# unparsable value falls back rather than to 0, which would dial nothing.
hope_app_port() {
  local p=""
  case "${HOPE_APP_PORT:-}" in
    ''|*[!0-9]*) ;;
    *) printf '%s' "$HOPE_APP_PORT"; return 0 ;;
  esac
  [ -f "$HOPE_DEPLOY_DIR/.env" ] && p="$(sed -n 's/^APP_PORT=//p' "$HOPE_DEPLOY_DIR/.env" | tail -1 | tr -d '[:space:]')"
  case "$p" in ''|*[!0-9]*) p="" ;; esac
  printf '%s' "${p:-7080}"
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

# ── The PACS legs ────────────────────────────────────────────────────────────
# The viewer's DICOMweb path, requested from the host on the port a
# radiologist's browser uses. This is the probe that answers "can a study be
# opened?", because it walks the viewer's nginx to Orthanc the way the viewer
# does. Orthanc answering on its own :8042 cannot answer that — a healthy
# Orthanc behind a viewer that cannot resolve it is precisely the 2026-11-22
# shape, and it is why this file used to get it wrong.
pacs_code() {
  curl -s -o /dev/null -w '%{http_code}' --max-time "${2:-10}" \
    "http://127.0.0.1:${PACS_VIEWER_PORT}$1" || true
}

# Is Orthanc itself up, as asked of its own published port? A 401/403 counts as
# UP: it means Orthanc answered and simply refuses an unauthenticated /system,
# which is the opposite of no answer at all.
orthanc_answers() {
  local c
  c="$(curl -s -o /dev/null -w '%{http_code}' --max-time "${1:-10}" \
    "http://127.0.0.1:${PACS_ORTHANC_PORT}/system" || true)"
  case "$c" in 200|401|403) return 0 ;; *) return 1 ;; esac
}

# Does the name the imaging sidecars dial resolve? Asked from inside one of them
# with its own runtime, because that is the leg that breaks: orthanc-puller,
# care-erp-sync and orthanc-retention all default ORTHANC_URL to
# http://care-orthanc:8042, and care-erp-sync logged 329 consecutive
# NameResolutionErrors for exactly that name on 2026-11-21 while Orthanc itself
# stayed up. nslookup is not installed in python:3.11-slim, so the probe uses
# socket.gethostbyname — the call the application itself makes. The host is
# passed in the environment rather than interpolated into the source.
#
# Three answers, not two, with the same discipline as alias_state(): a probe
# that could not run must never be read as "resolves", because "nothing is
# missing" is what unlocks a restart.
pacs_alias_state() {
  local out rc=0 first
  out="$(timeout 20 docker exec -e PACS_DNS_PROBE_HOST="$PACS_ORTHANC_CONTAINER" \
    "$PACS_SYNC_CONTAINER" python -c \
    'import os,socket;print(socket.gethostbyname(os.environ["PACS_DNS_PROBE_HOST"]))' 2>&1)" || rc=$?
  first="$(printf '%s' "$out" | head -1)"
  case "$out" in
    *gaierror*|*NameError*|*"not resolved"*|*TemporaryHostError*)
      printf 'missing\t%s\n' "$first"; return 0 ;;
  esac
  if [ "$rc" = 0 ]; then
    printf 'ok\t%s\n' "$first"
  else
    printf 'dead\t%s (docker exec rc=%s)\n' "${first:-no output}" "$rc"
  fi
}

pacs_viewer_ready() { [ "$(pacs_code "$PACS_PROBE_PATH" 15)" = "200" ]; }

# ── The HOPE legs ────────────────────────────────────────────────────────────
# Asked from the host on the published port, exactly like the ERP and imaging
# doors: no daemon call, so a wedged dockerd makes this answer fast and wrong
# rather than hanging the run.
hope_code() {
  curl -s -o /dev/null -w '%{http_code}' --max-time "${2:-10}" \
    "http://127.0.0.1:${HOPE_APP_PORT}$1" || true
}

hope_declared() { [ -f "$HOPE_DEPLOY_DIR/docker-compose.yml" ]; }

# Timed, read-only, and the weakest kind of no: a "not running" here only skips
# the probe, it never restarts anything. Same discipline as pacs_running().
hope_running() {
  timeout "${DOCKER_INSPECT_TIMEOUT:-15}" docker inspect -f '{{.State.Status}}' \
    "$HOPE_APP_CONTAINER" >/dev/null 2>&1 || return 1
  return 0
}

# Does the name the HOPE app dials resolve? nslookup is not in that image, and
# getent is, so the probe is the libc lookup the application itself makes.
#
# THREE answers, not two, with the same rule as alias_state(): a probe that
# could not run is never read as "resolves", because "nothing is missing" is what
# unlocks a restart. Here the codes are not guesses: `getent hosts <name>` exits
# 2 when the host is simply not found, which is what it did to the app's view of
# postgres at 02:07 on 2026-11-29, while exiting 0 with an address for the
# reverse direction. 126/127 would mean getent itself is missing or unrunnable —
# that is `dead`, and it must not send the billing database through a restart.
hope_alias_state() {
  local out rc=0 first
  out="$(timeout 12 docker exec "$HOPE_APP_CONTAINER" getent hosts "$HOPE_DB_SERVICE" 2>&1)" || rc=$?
  first="$(printf '%s' "$out" | head -1)"
  if [ "$rc" = 2 ]; then
    printf 'missing\t%s\n' "$first"; return 0
  fi
  case "$out" in
    *"Temporary failure in name resolution"*|*NXDOMAIN*|*"Name or service not known"*)
      printf 'missing\t%s\n' "$first"; return 0 ;;
  esac
  if [ "$rc" = 0 ]; then
    printf 'ok\t%s\n' "$first"
  else
    printf 'dead\t%s (docker exec rc=%s)\n' "${first:-no output}" "$rc"
  fi
}

hope_ready() { [ "$(hope_code "$HOPE_PROBE_PATH" 15)" = "200" ]; }

# ── Clinic hours: the window in which the imaging stack must not be touched ──
# The owner's ruling on this feature, 2026-11-26. The unattended tick may repair
# the ERP's names at any hour of the day, but an Orthanc restart is held while
# the clinic is open, and the reason is neither load nor decorative caution:
# stopping care-orthanc cuts every C-STORE a console is mid-way through pushing,
# and a study that arrives in pieces is the defect this clinic has been unravelling
# all month — the localiser lands, the recons do not, and finding them again needs
# a console C-FIND keyed on the study UID and a person. The ERP's own peak window
# is reused rather than re-declared (IST 08:00–18:00,
# artifacts/api-server/src/lib/clinicPeakHours.ts, same two env overrides and the
# same disable switch), so one definition of "clinic hours" governs both halves of
# this box. A puller that stays dark until the evening is now repaired by the
# retry queue and the carried-deficit check; an interrupted scanner push is not.
#
# IST is computed from the epoch rather than from TZ= because this script must not
# assume tzdata on a Synology: +05:30 is 19,800 s and no DST has ever applied.
#
# CLINIC_PEAK_NOW_EPOCH is the seam the test harness pins the clock with. Nothing
# in production sets it, and an unparsable value falls back to the real clock
# rather than to whichever side of the window happens to be safer to assume.
CLINIC_PEAK_START="${CLINIC_PEAK_HOURS_START:-08:00}"
CLINIC_PEAK_END="${CLINIC_PEAK_HOURS_END:-18:00}"

# HH:MM -> minutes, with a named fallback, because a typo in an override must not
# silently move the window: 08:0 is not 08:00 and would otherwise read as "no
# clinic hours at all", which is the reading that restarts Orthanc at noon.
hm_to_minutes() {
  local raw="${1//[[:space:]]/}" h m
  case "$raw" in
    *[0-9]:[0-9][0-9]) ;;
    *) printf '%s\n' "$2"; return 0 ;;
  esac
  h="${raw%%:*}"; m="${raw##*:}"
  h=$((10#$h)); m=$((10#$m))
  if [ "$h" -gt 23 ] || [ "$m" -gt 59 ]; then
    printf '%s\n' "$2"; return 0
  fi
  printf '%s\n' $((h * 60 + m))
}

clinic_peak_now() {
  # Exactly the two values clinicPeakHours.ts reads, and nothing else: a synonym
  # accepted here but ignored there (no, off) would disable this hold while the
  # ERP still treated the window as open, which is the one divergence that could
  # restart Orthanc at noon.
  case "${CLINIC_PEAK_HOURS:-}" in
    false|0) return 1 ;;
  esac
  local now start end mins
  now="${CLINIC_PEAK_NOW_EPOCH:-}"
  case "$now" in ''|*[!0-9]*) now="$(date +%s)" ;; esac
  start="$(hm_to_minutes "$CLINIC_PEAK_START" 480)"
  end="$(hm_to_minutes "$CLINIC_PEAK_END" 1080)"
  mins=$(( ((now + 19800) / 60) % 1440 ))
  [ "$start" = "$end" ] && return 1
  if [ "$start" -lt "$end" ]; then
    { [ "$mins" -ge "$start" ] && [ "$mins" -lt "$end" ]; } && return 0
    return 1
  fi
  { [ "$mins" -ge "$start" ] || [ "$mins" -lt "$end" ]; } && return 0
  return 1
}

clinic_peak_label() { printf '%s–%s IST' "$CLINIC_PEAK_START" "$CLINIC_PEAK_END"; }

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
HOPE_APP_PORT="$(hope_app_port)"

# ── Step 1: is the clinic broken at all? ─────────────────────────────────────
# TWO doors are asked, because the desk has two: the ERP is the bill and the
# viewer is the film. Until 2026-11-22 this step asked the first and then
# vouched for the second from a config file. Both doors are plain HTTP against a
# published port, so neither can hang on a wedged daemon, and the one daemon
# call this step makes — is the viewer container even up? — is timed for exactly
# the reason di() is: an untimed inspect of a loading dockerd is the hang that
# held /tmp/care-recover.lock for the whole of 2026-11-22. Its answer is only
# ever used to SKIP a probe, never to restart something, which is why a timeout
# here is safe to read as "not up"; the verdict it produces is deferred to the
# far side of the daemon-serve gate, where the two readings can be told apart.
echo "" | tee -a "$LOG"
info "Probing the ERP through the port the desk uses ($BASE)"
hz="$(code "$BASE" /api/healthz 15)"
printf '  /api/healthz  → %s\n' "${hz:-no answer}" | tee -a "$LOG"

PACS_CODE=""
PACS_PROBE_RAN=0
PACS_NOT_INSPECTABLE=0
DEFER_IMAGING_VERDICT=0
if pacs_declared; then
  if pacs_running; then
    PACS_CODE="$(pacs_code "$PACS_PROBE_PATH" 15)"
    PACS_PROBE_RAN=1
    printf '  %s → %s   via http://127.0.0.1:%s (care-pacs viewer)\n' \
      "$PACS_PROBE_PATH" "${PACS_CODE:-no answer}" "$PACS_VIEWER_PORT" | tee -a "$LOG"
  else
    PACS_NOT_INSPECTABLE=1
    warn "care-pacs is deployed at $PACS_DEPLOY_DIR but no $PACS_VIEWER_CONTAINER container can be inspected — the imaging stack is not running, so its leg is not probed and not claimed either."
  fi
fi

# The third door. HOPE bills patients of its own now, and on 2026-11-29 it was
# the only stack that stayed broken — the ERP repaired itself at 01:40 and this
# script found nothing to do, while the bill desk went on reporting its database
# unreachable until someone looked at 08:30. A guard that reads two doors and
# vouches for the third from silence is what that morning was.
HOPE_CODE=""
HOPE_PROBE_RAN=0
HOPE_NOT_INSPECTABLE=0
if hope_declared; then
  if hope_running; then
    HOPE_CODE="$(hope_code "$HOPE_PROBE_PATH" 15)"
    HOPE_PROBE_RAN=1
    printf '  %s → %s   via http://127.0.0.1:%s (HOPE bill desk)\n' \
      "$HOPE_PROBE_PATH" "${HOPE_CODE:-no answer}" "$HOPE_APP_PORT" | tee -a "$LOG"
  else
    HOPE_NOT_INSPECTABLE=1
    warn "HOPE is deployed at $HOPE_DEPLOY_DIR but no $HOPE_APP_CONTAINER container can be inspected — its leg is not probed and not claimed either."
  fi
fi

if [ "$hz" = "200" ]; then
  if [ "$PACS_NOT_INSPECTABLE" = 1 ]; then
    # Deferred, not decided: an inspect that timed out against a wedged daemon
    # looks exactly like a stack that was never brought up, and the two have
    # different escalations (exit 11 with the unit restart named, versus exit 12
    # with nothing restarted). Step 2 asks the daemon over its socket first.
    DEFER_IMAGING_VERDICT=1
  fi
  DOWN_LEGS=""
  [ "$PACS_PROBE_RAN" = 1 ] && [ "${PACS_CODE:-000}" != "200" ] && DOWN_LEGS="$DOWN_LEGS imaging"
  [ "$HOPE_PROBE_RAN" = 1 ] && [ "${HOPE_CODE:-000}" != "200" ] && DOWN_LEGS="$DOWN_LEGS HOPE"
  if [ "$DEFER_IMAGING_VERDICT" = 0 ] && [ -z "$DOWN_LEGS" ]; then
    body="$(curl -s --max-time 12 "$BASE/api/health" || true)"
    if [ "$PACS_PROBE_RAN" = 0 ] && [ "$HOPE_PROBE_RAN" = 0 ]; then
      ok "The ERP is answering, and no imaging or HOPE stack is declared here. Nothing for this script to do."
    elif [ "$HOPE_PROBE_RAN" = 0 ]; then
      ok "The ERP and the imaging viewer are both answering. Nothing for this script to do."
    elif [ "$PACS_PROBE_RAN" = 0 ]; then
      ok "The ERP and the HOPE bill desk are both answering. Nothing for this script to do."
    else
      ok "All three doors answer — the ERP, the imaging viewer and the HOPE desk. Nothing for this script to do."
    fi
    printf '  commit=%s  artifactSha256=%s\n' \
      "$(printf '%s' "$body" | sed -n 's/.*"commit":"\([0-9a-f]*\)".*/\1/p' | head -c 12)" \
      "$(printf '%s' "$body" | sed -n 's/.*"artifactSha256":"\([0-9a-f]*\)".*/\1/p' | head -c 16)" | tee -a "$LOG"
    exit 0
  elif [ -n "$DOWN_LEGS" ]; then
    warn "The ERP is answering but${DOWN_LEGS} is not — the desk is still down."
    printf '  The ERP half below has nothing to repair; the other legs are diagnosed like any other.\n' | tee -a "$LOG"
  fi
fi

# ── Step 2: prove WHY before restarting anything ─────────────────────────────
echo "" | tee -a "$LOG"

# Asked FIRST, and it is the question that decides whether this script can do
# anything at all: every action below — inspect, exec, logs, compose restart —
# is a request to the daemon, so a daemon that is not serving makes this script
# a hang, not a repair. Tonight's fault (2026-11-22, 01:36:42 IST: dockerd
# restarted itself and was still not finished 40 minutes later) is that case,
# and it is the other half of the family this script only covers half of. The
# escalation for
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
  printf '  load bound (4,500 s by default: deliberate restarts measure 18-33 min, unattended\n' | tee -a "$LOG"
  printf '  crash starts measured 41m45s, 61m15s and 64m19s), and only then restarts the unit.\n' | tee -a "$LOG"
  printf '  Exiting BEFORE the container loop is the point: the untimed inspect on the next\n' | tee -a "$LOG"
  printf '  line is what silences a watchdog for the length of an outage.\n' | tee -a "$LOG"
  exit 11
fi

# The deferred imaging verdict, asked only now that the daemon has proved it
# serves. From here downward a stack that was never brought up and a wedged
# daemon that swallowed the timed inspect are the same single fact — an
# uninspectable container — and they have different escalations. The second has
# already exited 11 above with the unit restart named, which is why the verdict
# could not be given in Step 1.
IMAGING_DEFER_UNRESOLVED=0
if [ "$DEFER_IMAGING_VERDICT" = 1 ]; then
  printf '  The daemon serves, so %s really is not running: no study will open, and this\n' "$PACS_VIEWER_CONTAINER" | tee -a "$LOG"
  printf '  script does not bring up a stack that was never started. Read:\n' | tee -a "$LOG"
  printf '    cd %s && docker compose -p %s ps\n' "$PACS_DEPLOY_DIR" "$PACS_PROJECT_NAME" | tee -a "$LOG"
  if [ "$HOPE_PROBE_RAN" = 1 ] && [ "${HOPE_CODE:-000}" != "200" ]; then
    # Exiting here would be the old mistake in a new place: it would report on the
    # one leg this script cannot touch and stay silent on the one it can repair.
    # The imaging verdict is carried to the end of the run instead, where it still
    # costs exit 12 and nothing else.
    printf '%s!%s The imaging stack is left to an operator as above. The HOPE desk is down on its\n' "$YELLOW" "$NC" | tee -a "$LOG"
    printf '  own leg too, and that is a repair this script has — so the run continues.\n' | tee -a "$LOG"
    IMAGING_DEFER_UNRESOLVED=1
  else
    printf '%s!%s Exit 12 — the ERP is answering and the imaging stack is not up. Nothing was restarted,\n' "$YELLOW" "$NC" | tee -a "$LOG"
    printf '  and this does NOT disarm the guard: a later DNS fault on the billing desk is still acted on.\n' | tee -a "$LOG"
    exit 12
  fi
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

# ── The imaging half of the same question ────────────────────────────────────
# Asked only when the viewer actually failed Step 1, and answered with the same
# three states as the ERP names: a probe that could not run is never read as
# "resolves", and here it is also never read as "Orthanc is missing" — the
# restart below would drop every film the desk has open.
PACS_STATE="not-probed"
PACS_RAW=""
if [ "$PACS_PROBE_RAN" = 1 ] && [ "${PACS_CODE:-000}" != "200" ]; then
  echo "" | tee -a "$LOG"
  info "Diagnosing the imaging stack ($PACS_PROJECT_NAME at $PACS_DEPLOY_DIR)"
  for c in "$PACS_ORTHANC_CONTAINER" "$PACS_SYNC_CONTAINER" "$PACS_VIEWER_CONTAINER"; do
    printf '  %-18s %s\n' "$c" "$(di --format '{{.State.Status}} started={{.State.StartedAt}} restarts={{.RestartCount}}' "$c")" | tee -a "$LOG"
  done
  resp="$(pacs_alias_state)"
  PACS_STATE="${resp%%$'\t'*}"
  PACS_RAW="${resp#*$'\t'}"
  case "$PACS_STATE" in
    missing) printf '  %-14s → does not resolve from inside %s\n' "$PACS_ORTHANC_CONTAINER" "$PACS_SYNC_CONTAINER" | tee -a "$LOG" ;;
    ok)      printf '  %-14s → resolves\n' "$PACS_ORTHANC_CONTAINER" | tee -a "$LOG" ;;
    *)       printf '  %-14s → PROBE DID NOT RUN: %s\n' "$PACS_ORTHANC_CONTAINER" "$PACS_RAW" | tee -a "$LOG" ;;
  esac
  if orthanc_answers 10; then
    printf '  Orthanc itself: answers on :%s\n' "$PACS_ORTHANC_PORT" | tee -a "$LOG"
  else
    printf '  Orthanc itself: NO ANSWER on :%s\n' "$PACS_ORTHANC_PORT" | tee -a "$LOG"
  fi
fi

# ── The HOPE half of the same question ───────────────────────────────────────
# Asked only when the desk actually failed Step 1, answered with the same three
# states as the ERP names, and never concluded from the compose file: what makes
# this leg worth a restart is the app's own view of the name it dials, measured
# from inside its own container.
HOPE_STATE="not-probed"
HOPE_RAW=""
HOPE_REASON=""
if [ "$HOPE_PROBE_RAN" = 1 ] && [ "${HOPE_CODE:-000}" != "200" ]; then
  echo "" | tee -a "$LOG"
  info "Diagnosing the HOPE desk (deployed at $HOPE_DEPLOY_DIR)"
  for c in "$HOPE_APP_CONTAINER" "$HOPE_DB_CONTAINER"; do
    printf '  %-20s %s\n' "$c" "$(di --format '{{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} started={{.State.StartedAt}} restarts={{.RestartCount}}' "$c")" | tee -a "$LOG"
  done
  resp="$(hope_alias_state)"
  HOPE_STATE="${resp%%$'\t'*}"
  HOPE_RAW="${resp#*$'\t'}"
  case "$HOPE_STATE" in
    missing) printf '  %-16s → not found from inside %s (rc=2: the alias is gone)\n' "$HOPE_DB_SERVICE" "$HOPE_APP_CONTAINER" | tee -a "$LOG" ;;
    ok)      printf '  %-16s → resolves\n' "$HOPE_DB_SERVICE" | tee -a "$LOG" ;;
    *)       printf '  %-16s → PROBE DID NOT RUN: %s\n' "$HOPE_DB_SERVICE" "$HOPE_RAW" | tee -a "$LOG" ;;
  esac
  # The reverse direction is the discriminator between "the network is dead" and
  # "one alias is missing". On 2026-11-29 the app could not name postgres while
  # postgres named the app at 192.168.64.4, which is what proved the fix was a
  # restart of the DB rather than of the network or of the app.
  printf '  %-16s → %s\n' "reverse lookup" "$(timeout 12 docker exec "$HOPE_DB_CONTAINER" getent hosts "$HOPE_APP_CONTAINER" 2>&1 | head -1 || true)" | tee -a "$LOG"
  HOPE_REASON="$(curl -s --max-time 12 "http://127.0.0.1:${HOPE_APP_PORT}${HOPE_PROBE_PATH}" 2>/dev/null \
    | tr ',' '\n' | grep -i -m 3 -E 'db|database|status|unreachable' | tr -d '\r' | paste -sd' ' - || true)"
  printf '  /api/health says: %s\n' "${HOPE_REASON:-no body read}" | tee -a "$LOG"
fi

if [ -n "${UNKNOWN// /}" ]; then
  warn "Could not read the DNS state for:$UNKNOWN — nslookup did not answer from inside $WEB_CONTAINER."
  printf '  This script will not restart the clinic on a guess. Read the raw output above;\n' | tee -a "$LOG"
  printf '  if %s itself is down, that is a different outage:  docker logs --tail 60 %s\n' "$WEB_CONTAINER" "$WEB_CONTAINER" | tee -a "$LOG"
  exit 9
fi

# A PACS probe that could not read the name must not send the imaging half down
# the exit-9 path — the ERP's own DNS state was readable, so the ERP verdict
# stands — but it does stop the imaging restart, which is why the repair below
# only accepts PACS_STATE=missing.
if [ "$PACS_STATE" = dead ]; then
  warn "The imaging DNS probe did not run ($PACS_RAW), so this script will not restart the PACS on a guess."
  printf '  Read: docker logs --tail 60 %s\n' "$PACS_SYNC_CONTAINER" | tee -a "$LOG"
fi

# Same rule for HOPE: an unreadable DNS state never unlocks a database restart.
# With the app container down, `docker exec` fails with its own rc and that is a
# dead probe, not a missing alias — the difference matters because the repair
# below stops the billing database.
if [ "$HOPE_STATE" = dead ]; then
  warn "The HOPE DNS probe did not run ($HOPE_RAW), so this script will not restart its database on a guess."
  printf '  Read: docker logs --tail 60 %s\n' "$HOPE_APP_CONTAINER" | tee -a "$LOG"
fi

if [ -z "${MISSING// /}" ] && [ "$PACS_STATE" != "missing" ] && [ "$HOPE_STATE" != "missing" ]; then
  warn "No service name is missing, so this is NOT the live-restore DNS defect."
  # The other half of "a different reason", learned at 03:00 IST on 2026-11-26.
  # The ERP was data-dead while every line printed above said healthy: care-db and
  # care-redis had been recreated outside compose, so they moved onto each other's
  # pinned addresses while care-api kept the /etc/hosts entries compose had written
  # for it — the api was dialling Redis on 5432 and Postgres on 6379. A NAME that
  # resolves is not a NAME that reaches the right machine, and with static pins
  # there is no DNS left to fail, which is precisely why all four probes above
  # passed and the guard reported rc=4 for 40 minutes. So ask the API what it
  # thinks of its own database, and if it says unreachable, print the pairs.
  hz_body="$(curl -s --max-time 12 "$BASE/api/healthz" 2>/dev/null || true)"
  if printf '%s' "$hz_body" | grep -q '"db"[[:space:]]*:[[:space:]]*"unreachable"'; then
    warn "The API reports its DATABASE unreachable while every service name resolves. That is the pinned addresses, not DNS."
    api_hosts="$(timeout 12 docker exec "$API_CONTAINER" cat /etc/hosts 2>/dev/null || true)"
    mismatch=""
    for pair in "db $DB_CONTAINER" "redis $REDIS_CONTAINER"; do
      pn="${pair%% *}"
      pc="${pair#* }"
      pin="$(printf '%s\n' "$api_hosts" | awk -v n="$pn" \
        '{ for (i = 2; i <= NF; i++) if ($i == n) { print $1; exit } }')"
      live="$(di_q --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$pc" | head -1)"
      created="unknown"
      case "$(di_q --format '{{json .NetworkSettings.Networks}}' "$pc")" in
        *'"IPAMConfig":null'*) created="no — recreated outside compose" ;;
        *'"IPAMConfig"'*) created="yes" ;;
      esac
      printf '  %-12s pinned=%-16s live=%-16s created-by-compose=%s\n' \
        "$pc" "${pin:-unreadable}" "${live:-unreadable}" "$created" | tee -a "$LOG"
      if [ -n "$pin" ] && [ -n "$live" ] && [ "$pin" != "$live" ]; then
        mismatch="$mismatch $pc"
      fi
    done
    if [ -n "${mismatch// /}" ]; then
      printf '  %s: the live address is not the one the API dials for it.%s\n' "${mismatch# }" "$NC" | tee -a "$LOG"
      printf '  Recreate the pair through compose (measured on this box 2026-11-26: under a\n' | tee -a "$LOG"
      printf '  minute, and the api recovers without a restart):\n' | tee -a "$LOG"
      printf '    mkdir -p %s\n' "$DEPLOY_LOCK_DIR" | tee -a "$LOG"
      printf '    docker stop -t 20 %s %s && docker rm %s %s\n' \
        "$DB_CONTAINER" "$REDIS_CONTAINER" "$DB_CONTAINER" "$REDIS_CONTAINER" | tee -a "$LOG"
      printf '    docker compose -p %s up -d --no-deps db\n' "$PROJECT_NAME" | tee -a "$LOG"
      printf '    docker compose -p %s up -d --no-deps redis\n' "$PROJECT_NAME" | tee -a "$LOG"
      printf '    rm -f %s/pid && rmdir %s\n' "$DEPLOY_LOCK_DIR" "$DEPLOY_LOCK_DIR" | tee -a "$LOG"
      printf '  Stop BOTH before starting either: recreating one alone asks the engine to give it the\n' | tee -a "$LOG"
      printf '  address the other still holds, and that is refused. This script will not do it for you:\n' | tee -a "$LOG"
      printf '  recreating the clinic database is not an unattended job. Exit stays 4.\n' | tee -a "$LOG"
    else
      printf '  The pins and the live addresses agree (or could not be read), so this is a database\n' | tee -a "$LOG"
      printf '  fault and not an addressing one. Read:  docker logs --tail 60 %s\n' "$DB_CONTAINER" | tee -a "$LOG"
      printf '  and if the database is the fault, stop and call the owner.\n' | tee -a "$LOG"
    fi
    exit 4
  fi
  printf '  Do not let this script restart services blind. Read:\n' | tee -a "$LOG"
  printf '    docker logs --tail 80 %s\n    docker logs --tail 40 %s\n' "$API_CONTAINER" "$DB_CONTAINER" | tee -a "$LOG"
  if [ "$PACS_PROBE_RAN" = 1 ] && [ "${PACS_CODE:-000}" != "200" ]; then
    printf '  The viewer is not serving %s and no name is missing, so it is not this defect either:\n' "$PACS_PROBE_PATH" | tee -a "$LOG"
    printf '    docker logs --tail 80 %s\n    %s\n' "$PACS_VIEWER_CONTAINER" "curl -sS -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:${PACS_VIEWER_PORT}${PACS_PROBE_PATH}" | tee -a "$LOG"
  fi
  if [ "$HOPE_PROBE_RAN" = 1 ] && [ "${HOPE_CODE:-000}" != "200" ]; then
    printf '  The HOPE desk is not serving %s and its name still resolves, so this is not the alias defect\n' "$HOPE_PROBE_PATH" | tee -a "$LOG"
    printf '  either — restarting %s would bounce a working database for nothing:\n' "$HOPE_DB_CONTAINER" | tee -a "$LOG"
    printf '    docker logs --tail 80 %s\n    docker logs --tail 40 %s\n' "$HOPE_APP_CONTAINER" "$HOPE_DB_CONTAINER" | tee -a "$LOG"
    printf '  and read what its own health says:  curl -s http://127.0.0.1:%s%s\n' "$HOPE_APP_PORT" "$HOPE_PROBE_PATH" | tee -a "$LOG"
  fi
  printf '  and if the database is the fault, stop and call the owner.\n' | tee -a "$LOG"
  exit 4
fi

if [ "$MODE" = "check" ]; then
  echo "" | tee -a "$LOG"
  info "This is --check, so nothing was restarted. The fix, in the order that works:"
  printf '    %s --fix\n' "$0" | tee -a "$LOG"
  if [ -n "${MISSING// /}" ]; then
    printf '  or by hand, ONE AT A TIME, waiting between each: docker compose -p %s restart db\n' "$PROJECT_NAME" | tee -a "$LOG"
    printf '  (a single \`restart db redis api\` starts the api before Postgres accepts connections)\n' | tee -a "$LOG"
  fi
  if [ "$PACS_STATE" = "missing" ]; then
    printf '  and for the imaging stack, in ITS order: %s restart %s, then the viewer if it still will not serve:\n' "docker compose -p $PACS_PROJECT_NAME" "$PACS_ORTHANC_SERVICE" | tee -a "$LOG"
    printf '    cd %s && docker compose -p %s restart %s\n' "$PACS_DEPLOY_DIR" "$PACS_PROJECT_NAME" "$PACS_ORTHANC_SERVICE" | tee -a "$LOG"
    if clinic_peak_now; then
      printf '  It is %s now, so %s --fix will NOT run that line for you: an unattended Orthanc restart inside clinic hours can cut a console push mid-exam. Run it yourself if the films are needed, and the first tick outside the window does it alone.\n' "$(clinic_peak_label)" "$0" | tee -a "$LOG"
    fi
  fi
  if [ "$HOPE_STATE" = "missing" ]; then
    printf '  and for the HOPE desk, ONE container — the database owns the alias the app dials:\n' | tee -a "$LOG"
    printf '    docker restart -t 20 %s\n' "$HOPE_DB_CONTAINER" | tee -a "$LOG"
    printf '  then re-ask %s from inside %s; it must print an address, not exit 2.\n' "$HOPE_DB_SERVICE" "$HOPE_APP_CONTAINER" | tee -a "$LOG"
    printf '  Deliberately NOT `compose restart`: compose resolves the project from the\n' | tee -a "$LOG"
    printf '  directory or a -p flag, and a mismatched label is the recorded route to a fresh,\n' | tee -a "$LOG"
    printf '  empty pgdata volume — which is a lost ledger, not a slow desk.\n' | tee -a "$LOG"
    if [ "$HOPE_PROBE_RAN" = 1 ] && [ "${HOPE_CODE:-000}" != "200" ]; then
      printf '  %s --fix runs that restart itself, once per %ss, and proves the database kept its\n' "$0" "$HOPE_RESTART_COOLDOWN_S" | tee -a "$LOG"
      printf '  container id and volume before it calls the run recovered.\n' | tee -a "$LOG"
    fi
  fi
  exit 10
fi

# ── Step 3: recover, one service at a time, gated on usefulness ──────────────
#
# Each half is entered ONLY on its own proof. On 2026-11-22 the ERP and the
# PACS failed and recovered on different clocks, and a script that restarted
# both because one of them looked sick would bounce a working billing desk to
# fix a viewer — or the other way round, which is what the old "PACS is not
# affected" line amounted to.
restart_one() {
  local svc="$1" container="$2" limit="$3" probe="$4" runner="${5:-dc}"
  echo "" | tee -a "$LOG"
  info "Restarting $svc ($container) — it re-registers its DNS endpoint"
  if ! "$runner" restart "$svc" 2>&1 | tee -a "$LOG"; then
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

if [ -n "${MISSING// /}" ]; then
  DB_ID_BEFORE="$(di_q --format '{{.Id}}' "$DB_CONTAINER")"
  DB_VOL_BEFORE="$(di_q --format '{{range .Mounts}}{{.Name}} {{end}}' "$DB_CONTAINER")"
  [ -n "$DB_ID_BEFORE" ] || warn "care-db identity could not be read BEFORE the repair, so the after-comparison below cannot prove it was not recreated."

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
else
  echo "" | tee -a "$LOG"
  info "Skipping the ERP half — none of api/db/redis/web lost its name, so restarting them would bounce a working billing desk"
fi

# ── Step 3b: the imaging half, in ITS dependency order ──────────────────────
# orthanc first and the viewer last, because ohif declares depends_on:
# [orthanc], because it is Orthanc's DNS record the daemon dropped, and because
# the sidecars dial Orthanc's name rather than their own — restarting them
# re-registers nothing. Restarting the viewer is the last resort and not the
# first move: a radiologist mid-report loses every open study when its container
# stops, and on 2026-11-22 that is exactly the action this file used to wave
# through as "not affected".
#
# This half deliberately never exits with the ERP's mutation codes. 5, 6 and 7
# describe the DATABASE repair, and the guard's disarm set is written around the
# door that bills the patient: a viewer that stays broken must not silence the
# ERP recovery for the rest of the night. The imaging verdict is exit 12,
# reported in Step 5.
PACS_RESULT=skipped
PACS_STAMP="$LOG_DIR/recover-last-pacs-restart"
if [ "$PACS_PROBE_RAN" = 1 ] && [ "${PACS_CODE:-000}" != "200" ]; then
  PACS_RESULT=unrecovered
  if [ "$PACS_STATE" != "missing" ]; then
    PACS_RESULT=unproven
  else
    pacs_last="$(cat "$PACS_STAMP" 2>/dev/null || echo 0)"
    case "$pacs_last" in ''|*[!0-9]*) pacs_last=0 ;; esac
    pacs_since=$(( $(date +%s) - pacs_last ))
    if clinic_peak_now; then
      PACS_RESULT=held
      warn "Held: it is $(clinic_peak_label), so nothing in the imaging stack is restarted unattended. Stopping Orthanc cuts the C-STORE a scanner is mid-way through pushing, and a study that arrives in pieces has to be hunted down again by console C-FIND and a person — the puller staying dark until the window closes is the smaller loss, because its retry queue and the carried-deficit check already pick that up. If films must open now, as root, ONE AT A TIME:  cd $PACS_DEPLOY_DIR && docker compose -p $PACS_PROJECT_NAME restart $PACS_ORTHANC_SERVICE  — and the first tick outside $(clinic_peak_label) does the same by itself."
    elif [ "$pacs_since" -lt "$PACS_RESTART_COOLDOWN_S" ]; then
      PACS_RESULT=cooling
      warn "Not restarting the imaging stack: Orthanc was restarted ${pacs_since}s ago and the cooldown is ${PACS_RESTART_COOLDOWN_S}s. A viewer that stayed broken after that restart is not fixed by a second one, and a tick every five minutes would restart the imaging stack all night."
    else
      echo "" | tee -a "$LOG"
      info "Restarting $PACS_ORTHANC_SERVICE ($PACS_ORTHANC_CONTAINER) — its name is what the imaging sidecars dial"
      date +%s > "$PACS_STAMP" 2>/dev/null || warn "  Could not stamp $PACS_STAMP, so the next tick will not know this restart happened."
      if dc_pacs restart "$PACS_ORTHANC_SERVICE" 2>&1 | tee -a "$LOG"; then
        if ! wait_for "$PACS_VIEWER_CONTAINER to serve $PACS_PROBE_PATH" "$PACS_READY_TIMEOUT" pacs_viewer_ready; then
          # Orthanc came back and re-registered, and the film still will not
          # load. If Orthanc answers its own published port the fault has moved
          # to the viewer's leg, which is the last service in the imaging order.
          if orthanc_answers 10; then
            warn "  Orthanc answers on :$PACS_ORTHANC_PORT but $PACS_VIEWER_CONTAINER still does not serve $PACS_PROBE_PATH"
            info "Restarting $PACS_VIEWER_SERVICE ($PACS_VIEWER_CONTAINER) — last in the imaging dependency order"
            dc_pacs restart "$PACS_VIEWER_SERVICE" 2>&1 | tee -a "$LOG" || true
            wait_for "$PACS_VIEWER_CONTAINER" "$PACS_READY_TIMEOUT" pacs_viewer_ready || true
          fi
        fi
      else
        warn "  $PACS_ORTHANC_CONTAINER did not restart. Not retrying it, and not charging the failure to the ERP's exit codes."
      fi
    fi
  fi
fi

# ── Step 3c: the HOPE half ───────────────────────────────────────────────────
# One container, restarted by its own name. NOT compose: `dc()` here would run
# compose under the ERP's project name in the ERP's directory, and the same
# mistake made against HOPE's project is the recorded route to a fresh, empty
# pgdata volume — the 2026-11-22 delete that this file's own history names. A
# restart cannot recreate a container, so it cannot lose the ledger; a `compose up
# -d` under the wrong label can. That is why this leg does not use restart_one().
#
# Held to no clinic-hours rule, unlike the imaging leg, and deliberately: the ERP
# half has always repaired names at any hour on the owner's ruling, and a stopped
# Postgres costs a desk that is already down — HOPE got here only because the door
# answered non-200 in the first place, so nothing that could have succeeded is in
# flight. An Orthanc restart is different because a scanner push that arrives in
# pieces has to be hunted down by console and a person; a failed bill save is
# re-typed in ten seconds.
#
# Like the imaging half, this never exits with 5, 6 or 7. Those codes describe the
# CARE database and they disarm the guard for the ERP; a HOPE-only failure must not
# silence the repair of the clinic that shares the daemon. Exit is 13, reported in
# Step 5b.
HOPE_RESULT=skipped
HOPE_STAMP="$LOG_DIR/$HOPE_STAMP_NAME"
if [ "$HOPE_PROBE_RAN" = 1 ] && [ "${HOPE_CODE:-000}" != "200" ]; then
  HOPE_RESULT=unrecovered
  if [ "$HOPE_STATE" != "missing" ]; then
    HOPE_RESULT=unproven
    warn "The HOPE desk is not serving and its DNS state was not read as missing, so its database is not restarted on a guess."
  else
    hope_last="$(cat "$HOPE_STAMP" 2>/dev/null || echo 0)"
    case "$hope_last" in ''|*[!0-9]*) hope_last=0 ;; esac
    hope_since=$(( $(date +%s) - hope_last ))
    if [ "$hope_since" -lt "$HOPE_RESTART_COOLDOWN_S" ]; then
      HOPE_RESULT=cooling
      warn "Not restarting $HOPE_DB_CONTAINER: it was restarted ${hope_since}s ago and the cooldown is ${HOPE_RESTART_COOLDOWN_S}s. A desk still down after that restart is not fixed by a second one, and a tick every five minutes would bounce the billing database all night."
    else
      echo "" | tee -a "$LOG"
      HOPE_DB_ID_BEFORE="$(di_q --format '{{.Id}}' "$HOPE_DB_CONTAINER")"
      HOPE_DB_VOL_BEFORE="$(di_q --format '{{range .Mounts}}{{.Name}} {{end}}' "$HOPE_DB_CONTAINER")"
      [ -n "$HOPE_DB_ID_BEFORE" ] || warn "$HOPE_DB_CONTAINER identity could not be read BEFORE the repair, so the after-comparison cannot prove it was not recreated."
      info "Restarting $HOPE_DB_CONTAINER — it owns the $HOPE_DB_SERVICE alias the app dials"
      date +%s > "$HOPE_STAMP" 2>/dev/null || warn "  Could not stamp $HOPE_STAMP, so the next tick will not know this restart happened."
      if timeout 90 docker restart -t 20 "$HOPE_DB_CONTAINER" 2>&1 | tee -a "$LOG"; then
        if ! wait_for "$HOPE_DB_CONTAINER to serve $HOPE_PROBE_PATH" "$HOPE_READY_TIMEOUT" hope_ready; then
          # Postgres came back and re-registered, and the desk still says
          # unreachable. That is the app's connection pool holding a dead socket
          # across the restart, not a missing name — ask the name again rather
          # than assuming, and restart the app only if the alias is now fine.
          resp="$(hope_alias_state)"
          HOPE_STATE="${resp%%$'\t'*}"
          HOPE_RAW="${resp#*$'\t'}"
          printf '  after the restart, %-12s → %s\n' "$HOPE_DB_SERVICE" "$HOPE_STATE" | tee -a "$LOG"
          if [ "$HOPE_STATE" = "ok" ]; then
            warn "  $HOPE_DB_SERVICE resolves now but $HOPE_APP_CONTAINER still does not serve $HOPE_PROBE_PATH — its pool is holding the dead connection."
            info "Restarting $HOPE_APP_CONTAINER — last in the HOPE order, and only because the name already came back"
            timeout 90 docker restart -t 15 "$HOPE_APP_CONTAINER" 2>&1 | tee -a "$LOG" || true
            if wait_for "$HOPE_APP_CONTAINER to serve $HOPE_PROBE_PATH" "$HOPE_READY_TIMEOUT" hope_ready; then
              HOPE_RESULT=recovered
            fi
          else
            warn "  $HOPE_DB_SERVICE still does not resolve after restarting its own container, so this is not the alias defect. Read:  docker logs --tail 60 $HOPE_DB_CONTAINER"
          fi
        else
          HOPE_RESULT=recovered
        fi
      else
        HOPE_RESULT=failed
        printf '%s✗ %s did not restart.%s Not retrying it, and not charging the failure to the exit codes of the CARE database repair.\n' \
          "$RED" "$HOPE_DB_CONTAINER" "$NC" | tee -a "$LOG"
      fi

      # The ledger proof: same container, same volume. A `docker restart` cannot
      # change either, so if it did something outside this script already acted.
      HOPE_DB_ID_AFTER="$(di_q --format '{{.Id}}' "$HOPE_DB_CONTAINER")"
      HOPE_DB_VOL_AFTER="$(di_q --format '{{range .Mounts}}{{.Name}} {{end}}' "$HOPE_DB_CONTAINER")"
      if [ -n "$HOPE_DB_ID_BEFORE" ] && { [ "$HOPE_DB_ID_BEFORE" != "$HOPE_DB_ID_AFTER" ] || [ "$HOPE_DB_VOL_BEFORE" != "$HOPE_DB_VOL_AFTER" ]; }; then
        printf '\n%s✗ STOP%s — %s changed identity or volume (%s/%s → %s/%s). This script only restarts it; find out what recreated it before the desk posts another bill.\n' \
          "$BOLD" "$RED" "$HOPE_DB_CONTAINER" "$HOPE_DB_ID_BEFORE" "$HOPE_DB_VOL_BEFORE" "$HOPE_DB_ID_AFTER" "$HOPE_DB_VOL_AFTER" | tee -a "$LOG"
        printf '  This is reported as exit 13, NOT as a disarming 7: the CARE database was not touched,\n' | tee -a "$LOG"
        printf '  and the guard must stay armed for the clinic that shares this daemon.\n' | tee -a "$LOG"
        HOPE_RESULT=recreated
      elif [ "$HOPE_RESULT" = "recovered" ]; then
        ok "$HOPE_DB_CONTAINER is the same container on the same volume and the desk answers $HOPE_PROBE_PATH (id ${HOPE_DB_ID_AFTER:0:12})"
      fi
    fi
  fi
fi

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

# ── Step 5: the imaging verdict, on its own clock ───────────────────────────
# Asked whenever the viewer was probed, so an operator is never handed "PACS is
# fine" by a script that did not ask it. This is the leg the ERP half used to
# declare unaffected from one config file while care-ohif's nginx logged 666
# unresolved-Orthanc lines inside a single 15-minute window.
PACS_FINAL=""
if [ "$PACS_PROBE_RAN" = 1 ]; then
  echo "" | tee -a "$LOG"
  PACS_FINAL="$(pacs_code "$PACS_PROBE_PATH" 15)"
  printf '  %-22s → %s\n' "PACS $PACS_PROBE_PATH" "${PACS_FINAL:-no answer}" | tee -a "$LOG"
fi

# ── Step 5b: the HOPE verdict, on its own clock ─────────────────────────────
HOPE_FINAL=""
HOPE_BAD=0
if [ "$HOPE_PROBE_RAN" = 1 ]; then
  echo "" | tee -a "$LOG"
  HOPE_FINAL="$(hope_code "$HOPE_PROBE_PATH" 15)"
  printf '  %-22s → %s\n' "HOPE $HOPE_PROBE_PATH" "${HOPE_FINAL:-no answer}" | tee -a "$LOG"
fi

echo "" | tee -a "$LOG"
info "Remaining checks this script cannot do for you"
printf '    staff login, one bill saved, one report signed (signing needs a published presentation)\n' | tee -a "$LOG"

if [ "$HOPE_PROBE_RAN" = 1 ] && [ "$HOPE_FINAL" != "200" ]; then
  HOPE_BAD=1
  printf '  The HOPE BILL DESK is not serving %s (%s), so its patients cannot be billed.\n' \
      "$HOPE_PROBE_PATH" "${HOPE_FINAL:-no answer}" | tee -a "$LOG"
    printf '  Read, in this order:\n' | tee -a "$LOG"
    printf '    docker logs --tail 80 %s\n    docker logs --tail 60 %s\n' "$HOPE_APP_CONTAINER" "$HOPE_DB_CONTAINER" | tee -a "$LOG"
    printf '    docker exec %s getent hosts %s   # 2 = the alias is still missing\n' "$HOPE_APP_CONTAINER" "$HOPE_DB_SERVICE" | tee -a "$LOG"
    case "$HOPE_RESULT" in
      unproven)
        printf '%s!%s Exit 13 — the HOPE leg is down and its DNS state could not be read, so nothing in it was restarted.\n' "$YELLOW" "$NC" | tee -a "$LOG" ;;
      cooling)
        printf '%s!%s Exit 13 — the HOPE leg is down and its restart cooldown (%ss) has not expired, so its database was not restarted twice.\n' \
          "$YELLOW" "$NC" "$HOPE_RESTART_COOLDOWN_S" | tee -a "$LOG" ;;
      failed)
        printf '%s!%s Exit 13 — %s would not restart. The daemon was asked and refused; read the unit, not this script.\n' \
          "$YELLOW" "$NC" "$HOPE_DB_CONTAINER" | tee -a "$LOG" ;;
      recreated)
        printf '%s!%s Exit 13 — the HOPE database is not the container this script restarted. STOP and find out what recreated it before the desk writes to a volume nobody is backing up.\n' \
          "$YELLOW" "$NC" | tee -a "$LOG" ;;
      *)
        printf '%s!%s Exit 13 — the HOPE leg was repaired as far as this script dares and the desk still will not serve.\n' "$YELLOW" "$NC" | tee -a "$LOG" ;;
    esac
    printf '  This does NOT disarm the guard: exit 13 describes HOPE, and CARE'"'"'s own database was left\n' | tee -a "$LOG"
    printf '  alone unless the lines above say otherwise.\n' | tee -a "$LOG"
fi

if [ "$IMAGING_DEFER_UNRESOLVED" = 1 ]; then
  printf '  The imaging stack was found not running and this script does not bring up a stack that was\n' | tee -a "$LOG"
  printf '  never started, so that leg is still yours to read above. Not disarming the guard.\n' | tee -a "$LOG"
  if [ "$HOPE_BAD" = 1 ]; then exit 13; fi
  exit 12
fi

if [ "$PACS_PROBE_RAN" = 1 ] && [ "$PACS_FINAL" != "200" ]; then
  printf '  The IMAGING viewer is not serving %s (%s), so no study will open.\n' \
    "$PACS_PROBE_PATH" "${PACS_FINAL:-no answer}" | tee -a "$LOG"
  printf '  Read, in this order:\n' | tee -a "$LOG"
  printf '    docker logs --tail 80 %s\n    docker logs --tail 60 %s\n' "$PACS_VIEWER_CONTAINER" "$PACS_SYNC_CONTAINER" | tee -a "$LOG"
  printf '    curl -sS -o /dev/null -w "%%{http_code}\\n" http://127.0.0.1:%s/system   # Orthanc, asked directly\n' "$PACS_ORTHANC_PORT" | tee -a "$LOG"
  case "$PACS_RESULT" in
    unproven)
      printf '%s!%s Exit 12 — the imaging leg is down and its DNS state could not be read, so nothing inside it was restarted.\n' "$YELLOW" "$NC" | tee -a "$LOG" ;;
    cooling)
      printf '%s!%s Exit 12 — the imaging leg is down and its restart cooldown (%ss) has not expired, so Orthanc was not restarted twice.\n' \
        "$YELLOW" "$NC" "$PACS_RESTART_COOLDOWN_S" | tee -a "$LOG" ;;
    held)
      printf '%s!%s Exit 12 — the imaging leg is down inside %s, so Orthanc was NOT restarted: a restart cuts the C-STORE a scanner is mid-way through, and a study that arrives in pieces costs more than a puller that waits. The command printed above does it by hand if films are needed now; the first tick outside the clinic window does it automatically.\n' \
        "$YELLOW" "$NC" "$(clinic_peak_label)" | tee -a "$LOG" ;;
    *)
      printf '%s!%s Exit 12 — the imaging leg was repaired as far as this script dares and it still will not serve.\n' "$YELLOW" "$NC" | tee -a "$LOG" ;;
  esac
  printf '  The ERP half is answering, so this does NOT disarm the guard: a later DNS fault on the billing desk is still acted on.\n' | tee -a "$LOG"
  if [ "$HOPE_BAD" = 1 ]; then
    printf '  HOPE is down on its own leg as well, and that is what exit 13 reports. Both are in the log.\n' | tee -a "$LOG"
    exit 13
  fi
  exit 12
fi

if [ "$HOPE_BAD" = 1 ]; then exit 13; fi

echo "" | tee -a "$LOG"
ok "Recovery complete. Full log: $LOG"
