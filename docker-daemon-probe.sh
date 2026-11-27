#!/bin/sh
# =============================================================================
# CARE ERP — read-only Docker daemon probe (Synology)
# Dr. Abinash Kumar, Care Diagnostics, Deoghar
# =============================================================================
# WHAT THIS IS
#   One sample of the Docker daemon's health, taken every few minutes, written to
#   a small file the ERP reads. The "Docker Daemon" light on My Daily Summary is
#   the standing answer to a question that so far could only be asked by hand,
#   after the damage: *did the daemon do something bad overnight?*  It can be read
#   at 08:30, because the probe already wrote down when dockerd last started, how
#   long it refused to answer, whether live-restore was on, and what that cost.
#
# WHY IT IS A SEPARATE SCRIPT FROM recover-guard.sh
#   The guard mutates (it restarts containers); this script only reads. Keeping
#   them apart is not tidiness, it is the light's reliability: the guard EXITS
#   BEFORE RUNNING ITS CHILD whenever the last recovery failed (rc 5-8 with no
#   $ACK file — recover-guard.sh:113-121). Piggybacking the daemon sample on that
#   tick would make the daemon light go stale at exactly the moment a recovery has
#   gone wrong, which is a blind spot designed into the one situation that needs
#   eyes. It would also tie a read-only observation to a lock that a deploy holds
#   for 20+ minutes.
#
# WHY THE API READS A FILE INSTEAD OF ASKING THE DAEMON ITSELF
#   The same reason ops.recovery_guard does: the file is written by the host even
#   when care-api is the broken thing, so an outage cannot silence the light that
#   reports it. It also means the ERP never needs /var/run/docker.sock, which is
#   root over the whole box. care-api reaches the file through the read-only bind
#   mount docker-compose.yml already has for the guard (DEPLOY_LOGS_HOST_DIR), so
#   this ships with no compose change and no new secret.
#
# WHAT IT USES, MEASURED ON THE CLINIC'S BOX 2026-11-13 AS abinash (NO ROOT):
#   curl --unix-socket /var/run/docker.sock http://localhost/_ping   → 200 "OK"
#   curl ... http://localhost/info        → "LiveRestoreEnabled":true, "ServerVersion":"24.0.2"
#   curl ... http://localhost/containers/<name>/json → "Status":"running", StartedAt
#   stat -c %Y /var/run/docker.pid → 1794499019 = 2026-11-12T15:56:59Z = 21:26:59 IST,
#     which is the approved live-restore rehearsal restart. The pid file's mtime
#     dates a daemon start to the second WITHOUT needing the daemon or systemd,
#     which matters because DSM's systemctl has no --value and a wedged client is
#     not a dead daemon.
#   /proc/uptime, date -u -d @<epoch>, GNU curl 7.86 with --unix-socket, awk, stat.
#   `docker` is NOT on this account's PATH (it lives in /usr/local/bin, which a
#   non-login cron PATH does not carry), so this script never calls it.
#   /var/packages/ContainerManager/etc/dockerd.json is root 0600, so live-restore
#   comes from the daemon's own /info instead of that file: it reports what is
#   ACTUALLY running, and it needs no root. Its one limit is worth saying — a
#   Container Manager package upgrade that rewrites dockerd.json only shows up
#   here once the daemon has restarted with the new file, and this script
#   detects that restart as its own event.
#   2026-11-26, same account, still NO root:
#   /sys/fs/cgroup/memory/docker/<64-hex container id>/memory.usage_in_bytes,
#   memory.max_usage_in_bytes, memory.limit_in_bytes and memory.failcnt are all
#   world-readable on this DSM (cgroup v1). That directory is the ONLY way to see a
#   container's ALL-TIME peak: `docker stats` prints one instant, so it could not
#   have shown the 4,178 MiB care-api reached during the Form F incident — by the
#   time anyone looked it was back to 833 MiB, and a later "no leak" reading would
#   have been unfalsifiable. The 64-hex ids come from the same
#   /containers/<name>/json bodies the stamps already come from, so this adds no
#   daemon call. Unlimited prints 9223372036854771712 (measured at the cgroup root,
#   where MemTotal is 16351524 kB); the script calls that 0, the same word
#   `docker inspect` uses.
#   cgroup v2 hosts — a developer's laptop, current CI — have no such path, and
#   PROBE_MEM_DIR exists so they point at a directory that is ABSENT rather than at
#   one whose empty contents would read as "using no memory".
#
# WHAT IT DOES NOT DO
#   Nothing. No restart, no write outside $GUARD_DIR, no lock, no database, no
#   credentials. Safe as often as you like, and safe to leave running through a
#   deploy.
#
# THE STATE IT KEEPS (why each field exists)
#   ping            ok | down | unknown. "down" is only ever a PROVED refusal to
#                   answer: curl could not connect, or timed out. Everything that
#                   merely stops this script from knowing — no curl, an option it
#                   does not support, an unreadable pid file — is "unknown", which
#                   the light reports as amber "cannot tell", never as an outage
#                   and never as health.
#   daemon_start    the current daemon's start instant, from the pid file. A
#                   CHANGE between two ticks is a dockerd restart, including one
#                   that happened while nobody was watching.
#   host_boot       kernel boot instant (now minus /proc/uptime), which separates
#                   a NAS reboot from a daemon-only restart. The 2026-11-10
#                   incident was a machine boot and behaved very differently from
#                   the 2026-11-12 daemon restart.
#   down_since      start of the window during which the daemon has not answered;
#                   0 when it does. Turns an outage into a measured duration.
#   ev_*            the newest incident, CARRIED FORWARD on every later tick, so a
#                   restart at 01:42 is still on the daily page at 08:30. Without
#                   carry-forward the light would forget an event five minutes
#                   after it happened, which is the one thing this page must not
#                   do. $EVENTS records the transitions for a human; the open
#                   state of a running window is $STATE, which is what the light
#                   reads.
#   stamps          per-container StartedAt fingerprints, kept from the last tick
#                   that could read them (carried through dark ticks, so the
#                   comparison after a restart has something to compare to).
#                   ev_stamps counts how many changed across an incident, which
#                   means an ERP container restarted during it — and this probe
#                   CANNOT tell a daemon kill from the recovery script's own
#                   restart or a deploy's recreate, so the light reports that the
#                   stamps changed and never names a cause it did not witness.
#   mem_avail_mb / mem_total_mb / swap_used_mb / load1
#                   host pressure, read from /proc on EVERY tick — including the
#                   ticks where the daemon is down, because memory and array pressure
#                   are the class of event that wedges dockerd here (the 21–22 Nov
#                   storm ran `docker ps` at 3,673,900 ms — 61 minutes against a
#                   20–40 ms baseline — with the daemon's threads blocked inside the
#                   kernel). A sample that exists only when the daemon answers is
#                   blind during the event the light is for.
#   reclaim_scans / reclaim_delta
#                   pgscan_direct_normal, and what it moved since the last tick.
#                   The counter alone is not a fact: it is cumulative and resets at
#                   boot, so a new sample after a reboot reads as "pressure fell to
#                   zero". The delta is the signal, and a counter that went
#                   BACKWARDS is reported as unknown, never as a negative rate.
#                   Measured reason to keep it: two host samples on 2026-11-26 that
#                   sit 5 min 44 s apart — one tick interval — at load1 4.25 with the
#                   ERP otherwise quiet, moved pgscan_direct_normal +38,336 pages and
#                   pgsteal_direct_normal +34,552 (≈150 MB scanned, ≈135 MB reclaimed
#                   by DIRECT reclaim, which is the kernel stealing memory inside an
#                   allocating process rather than in kswapd) and compact_stall +367.
#                   Over the 92 min from the first sample the same pair rose
#                   +161,064 / +150,013. That is the mechanism a stall is made of, and
#                   every other field in this file is blind to it. Five-minute
#                   granularity still means a spike inside one tick is missed; nothing
#                   here pretends otherwise.
#   mem_now / mem_peak
#                   per-container MiB, in the same `name:value` shape as `stamps`.
#                   `peak` is the all-time high for that container's CURRENT LIFE —
#                   a recreate resets the cgroup, so the number is not cumulative
#                   across a deploy. When NO container yielded a number these become
#                   the single word `unknown` rather than four `name:unknown` entries,
#                   because anything that splits the field would read four
#                   measurements of a host that gave none; a gap among containers that
#                   DID answer keeps its own `unknown`, which is a fact about that one.
#   mem_highest_mb  the largest peak among them, which is the single figure a memory
#                   limit has to sit above. `unknown`, not 0, when no cgroup could be
#                   read: a page that printed "0 MB" would be claiming an idle stack.
#   container_ids   the ids those numbers were read for. Carried through dark ticks
#                   for the same reason stamps are, and a container with no id (a
#                   body without one, or an unreadable tick with no history) reads
#                   `unknown` in both maps rather than inheriting a stranger's cgroup.
#
#   $MEM_LOG is the fourth file, one line per tick, capped at $MEM_KEEP (14 days at
#   5 minutes). The state file answers "what is it doing now"; only the log answers
#   "how close to its ceiling did it get, and how many times did the kernel refuse
#   it" — `failcnt`, which is the number that turns a limit from a guess into a
#   measurement. That question is a rate over days, so it cannot live in a file that
#   holds one tick. The 4,178 MiB care-api peak and duplicati's 176,520 refused
#   allocations (both 2026-11-26) came from reading these by hand once; this makes
#   them a series, which is what the clinic's memory bound has to be designed from.
#
#   Honest limit: a daemon stall that begins and ends inside one 5-minute tick is
#   not observable by a 5-minute poll. Nothing here pretends to catch that.
#
# USAGE (DSM Task Scheduler, or /etc/crontab — every 5 minutes, as abinash)
#   */5 * * * * abinash /volume1/docker/care-erp-github/docker-daemon-probe.sh >> /volume1/docker/care-deploy-logs/docker-daemon-probe.log 2>&1
#
#   That path is a SYMLINK into the checkout, not a copy — the rule deploy.sh and
#   recover-guard.sh follow, so a change on main cannot silently fail to reach
#   the box:
#     cd /volume1/docker/care-erp-github
#     ln -sfn care-on-synology1/docker-daemon-probe.sh docker-daemon-probe.sh
#     sh docker-daemon-probe.sh && cat /volume1/docker/care-deploy-logs/docker-daemon-state
#     tail -3 /volume1/docker/care-deploy-logs/docker-daemon-events
#
#   For a developer box: GUARD_DIR=/tmp/care-probe sh docker-daemon-probe.sh
#
#   Everything tunable has a PROBE_ / *_KEEP name, and the memory read is no
#   exception: PROBE_MEM_DIR and PROBE_PROC_DIR redirect the cgroup and /proc reads
#   (a harness points them at fixtures; a cgroup-v2 host leaves them absent and the
#   probe prints unknown). PROBE_CONTAINERS decides which containers get a memory
#   line — the ERP's four by default, and one crontab edit widens it to the
#   neighbours that were actually pinned at their ceiling on 2026-11-26:
#     PROBE_CONTAINERS="care-db care-redis care-api care-web erp-backup-runner erp-backup-duplicati"
#   That is a documentation note, not a default: widening the list widens the
#   daemon calls the probe makes every 5 minutes, and it should be a deliberate
#   change on the box rather than a surprise inside a deploy.
# =============================================================================

set -u

GUARD_DIR="${GUARD_DIR:-/volume1/docker/care-deploy-logs}"
STATE="${STATE:-${GUARD_DIR}/docker-daemon-state}"
EVENTS="${EVENTS:-${GUARD_DIR}/docker-daemon-events}"
# One compact memory sample per tick, kept beside the two files above. Section 6b
# writes it; the header says why it is a LOG and not one more state field.
MEM_LOG="${MEM_LOG:-${GUARD_DIR}/docker-mem-samples.log}"
MEM_KEEP="${MEM_KEEP:-4032}"   # 4032 ticks x 5 min = 14 days
# cgroup v1 on this DSM exposes each container's ALL-TIME peak here, and it is
# readable WITHOUT root (measured 2026-11-26 as abinash). Overridable so a
# developer box, or a cgroup-v2 host, points at something that does not exist
# rather than at a directory whose absence would look like "no memory used".
MEM_DIR="${PROBE_MEM_DIR:-/sys/fs/cgroup/memory/docker}"
# One knob for the three /proc files the pressure read uses, so a harness can point
# the whole host at a directory of fixtures instead of one path per file.
PROC_DIR="${PROBE_PROC_DIR:-/proc}"
SOCK="${DOCKER_SOCK:-/var/run/docker.sock}"
PID_FILE="${DOCKER_PID_FILE:-/var/run/docker.pid}"
UPTIME_FILE="${UPTIME_FILE:-/proc/uptime}"
CONTAINERS="${PROBE_CONTAINERS:-care-db care-redis care-api care-web}"
CURL_TIMEOUT="${PROBE_CURL_TIMEOUT:-8}"
INFO_TIMEOUT="${PROBE_INFO_TIMEOUT:-15}"
EVENTS_KEEP="${EVENTS_KEEP:-200}"
# A daemon that started at, or just after, the kernel's own start is a reboot.
BOOT_WINDOW_S="${BOOT_WINDOW_S:-120}"
TMPD="${TMPDIR:-/tmp}"

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

# One key out of the previous sample; "" when absent or unreadable.
prev_val() {
  [ -f "$STATE" ] || return 0
  sed -n "s/^$1=//p" "$STATE" 2>/dev/null | head -1
}

is_int() {
  case "${1:-}" in
    '' | *[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

iso_of() {
  date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf 'unknown\n'
}

# ── memory helpers: read-only, and none of them needs the daemon ──────────────
# One field out of a space-separated /proc file. meminfo prints `MemAvailable:`
# WITH a colon and vmstat prints `pgscan_direct_normal` without one, so both forms
# match here rather than the caller having to remember which file it is reading.
proc_value() {
  [ -r "$1" ] || return 0
  awk -v k="$2" '($1 == k || $1 == k ":") { print $2; exit }' "$1" 2>/dev/null
}

# kB — the unit both /proc files print — to whole MB. Anything that is not a number
# becomes the word `unknown` rather than an empty string, because `mem_avail_mb=`
# with nothing after the equals sign is what a reader calls zero.
to_mb() {
  is_int "${1:-}" || { printf 'unknown\n'; return; }
  awk -v kb="$1" 'BEGIN { printf "%d", (kb + 512) / 1024 }'
}

# The same rounding for a cgroup file, which prints BYTES, not the kB that /proc
# prints. It is a separate helper because reusing the one above is silently wrong by
# a factor of 1024: care-api's 4,178 MiB peak would be written as 4,277,184 and every
# number in the file would still look like a number.
bytes_to_mb() {
  is_int "${1:-}" || { printf 'unknown\n'; return; }
  awk -v b="$1" 'BEGIN { printf "%d", (b + 524288) / 1048576 }'
}

# One cgroup counter for ONE container. Both arguments are used, which is worth
# saying out loud: a helper that fixed either one would still print plausible
# numbers — it would just print one container's numbers for all four, and every
# total in the file would look self-consistent. Prints "" when the directory, the
# file or the value is unusable; the caller decides what that means.
cg_raw() {
  [ -n "${1:-}" ] || return 0
  file="${MEM_DIR}/${1}/${2}"
  [ -r "$file" ] || return 0
  value="$(head -1 "$file" 2>/dev/null | tr -d '[:space:]')"
  is_int "$value" || return 0
  printf '%s\n' "$value"
}

# GET on the daemon socket. Prints the body; $? is curl's own verdict, which is
# the part carrying the information.
api_get() {
  curl -s --max-time "$CURL_TIMEOUT" --unix-socket "$SOCK" "http://localhost$1" 2>/dev/null
}

mkdir -p "$GUARD_DIR" 2>/dev/null || {
  log "REFUSED — cannot create $GUARD_DIR"
  exit 1
}

NOW="$(date +%s)"
is_int "$NOW" || { log "REFUSED — 'date +%s' returned nothing usable on this host"; exit 1; }

# ── 1. does the daemon answer at all? ────────────────────────────────────────
PING_BODY="${TMPD}/care-daemon-probe-ping.$$"
rm -f "$PING_BODY" 2>/dev/null
METRICS="$(curl -s --max-time "$CURL_TIMEOUT" --unix-socket "$SOCK" \
  -o "$PING_BODY" -w '%{http_code} %{time_total}' http://localhost/_ping 2>/dev/null)"
PING_RC=$?
CODE="${METRICS%% *}"
TIME_TOTAL="${METRICS##* }"
PING_MS="$(printf '%s' "$TIME_TOTAL" | awk '{printf "%d", ($1 * 1000) + 0.5}' 2>/dev/null)"
is_int "$PING_MS" || PING_MS=unknown
BODY_OK=0
if [ -f "$PING_BODY" ] && grep -q 'OK' "$PING_BODY" 2>/dev/null; then BODY_OK=1; fi
rm -f "$PING_BODY" 2>/dev/null

# curl 7.86 on this box: 7 = nothing listening on that socket, 28 = the socket
# accepted and then said nothing before --max-time expired, which is what a
# mid-reload dockerd looks like.
if [ "$PING_RC" -eq 0 ] && [ "$CODE" = "200" ] && [ "$BODY_OK" -eq 1 ]; then
  PING=ok
elif [ "$PING_RC" -eq 7 ] || [ "$PING_RC" -eq 28 ]; then
  PING=down
else
  # rc 127 (no curl), rc 2 (unsupported option), a 200 without "OK", an empty
  # -w: all of these mean the probe could not tell, which is not an outage.
  PING=unknown
fi

# ── 2. which daemon is answering, and since when? ────────────────────────────
# Independent of the socket: the pid file's mtime outlives the daemon being down,
# which is exactly when the start instant is the most useful fact on the page.
DAEMON_START="$(stat -c %Y "$PID_FILE" 2>/dev/null | head -1)"
is_int "$DAEMON_START" || DAEMON_START=unknown

UPTIME_S="$(cut -d. -f1 "$UPTIME_FILE" 2>/dev/null | head -1)"
if is_int "$UPTIME_S"; then HOST_BOOT=$((NOW - UPTIME_S)); else HOST_BOOT=unknown; fi

# ── 2b. host memory pressure, read on EVERY tick ──────────────────────────────
# Not inside the `[ "$PING" = ok ]` guard, on purpose. Memory and array pressure are
# the class of event that wedges dockerd on this box: the 21–22 Nov storm ran `docker
# ps` at 3,673,900 ms (61 minutes, against a 20–40 ms baseline) with the daemon's own
# threads blocked inside the kernel. A sample taken only while the daemon is happy is
# blind during exactly the event it was built to describe. These reads touch /proc
# and nothing else — no socket, no daemon, no `docker` binary — so they cost the same
# when it is dead, which is when they are worth most.
MEM_TOTAL_MB=unknown
MEM_AVAIL_MB=unknown
SWAP_USED_MB=unknown
LOAD1=unknown
RECLAIM=unknown
RECLAIM_DELTA=unknown
MEMINFO="${PROC_DIR}/meminfo"
MEM_TOTAL_MB="$(to_mb "$(proc_value "$MEMINFO" MemTotal)")"
MEM_AVAIL_MB="$(to_mb "$(proc_value "$MEMINFO" MemAvailable)")"
SWAP_TOTAL_MB="$(to_mb "$(proc_value "$MEMINFO" SwapTotal)")"
SWAP_FREE_MB="$(to_mb "$(proc_value "$MEMINFO" SwapFree)")"
# Used, not free: the figure that means something at 08:30 is how much swap the box
# has already committed to, which is what a stall looks like from the outside.
if is_int "$SWAP_TOTAL_MB" && is_int "$SWAP_FREE_MB"; then
  SWAP_USED_MB=$((SWAP_TOTAL_MB - SWAP_FREE_MB))
fi
if [ -r "${PROC_DIR}/loadavg" ]; then
  LOAD1="$(cut -d' ' -f1 "${PROC_DIR}/loadavg" 2>/dev/null | head -1)"
  # A load average is a decimal; keep it as printed, and treat anything else — a
  # truncated read, a kernel without the file — as not knowing.
  case "$LOAD1" in
    '' | *[!0-9.]* | *. | .*) LOAD1=unknown ;;
  esac
fi
RECLAIM="$(proc_value "${PROC_DIR}/vmstat" pgscan_direct_normal)"
is_int "$RECLAIM" || RECLAIM=unknown

# Did this host give up ANYTHING? Section 6b uses it to decide whether to write a
# line, so a box with no readable /proc and no cgroup-v1 tree gets no log file at
# all rather than 4,032 lines of the word unknown — a file that looks like data and
# answers nothing. One readable field is enough to keep writing.
MEM_ANY=0
for v in "$MEM_TOTAL_MB" "$MEM_AVAIL_MB" "$SWAP_USED_MB" "$LOAD1" "$RECLAIM"; do
  [ "$v" = unknown ] || MEM_ANY=1
done

# ── 3. live-restore and engine version, from the daemon's own mouth ──────────
LIVE_RESTORE=unknown
LIVE_RESTORE_SRC=none
SERVER_VERSION=unknown
RUNNING=unknown
SEEN=unknown
if [ "$PING" = ok ]; then
  INFO="$(curl -s --max-time "$INFO_TIMEOUT" --unix-socket "$SOCK" http://localhost/info 2>/dev/null)"
  INFO_RC=$?
  if [ "$INFO_RC" -eq 0 ] && [ -n "$INFO" ]; then
    case "$INFO" in
      *'"LiveRestoreEnabled":true'*) LIVE_RESTORE=on; LIVE_RESTORE_SRC=daemon ;;
      *'"LiveRestoreEnabled":false'*) LIVE_RESTORE=off; LIVE_RESTORE_SRC=daemon ;;
    esac
    SERVER_VERSION="$(printf '%s' "$INFO" | tr ',' '\n' \
      | sed -n 's/.*"ServerVersion":"\([^"]*\)".*/\1/p' | head -1)"
    [ -n "$SERVER_VERSION" ] || SERVER_VERSION=unknown
  fi

  # ── 4. the ERP's own containers, as the daemon sees them ────────────────────
  RUNC=0
  SEENC=0
  NOW_STAMPS=""
  NOW_IDS=""
  for c in $CONTAINERS; do
    CBODY="$(api_get "/containers/$c/json")"
    if [ $? -ne 0 ] || [ -z "$CBODY" ]; then
      NOW_STAMPS="$NOW_STAMPS $c:err"
      continue
    fi
    CST="$(printf '%s' "$CBODY" | tr ',' '\n' \
      | sed -n 's/.*"Status":"\([a-z]*\)".*/\1/p' | head -1)"
    CSA="$(printf '%s' "$CBODY" | tr ',' '\n' \
      | sed -n 's/.*"StartedAt":"\([^"]*\)".*/\1/p' | head -1)"
    # The same body already fetched for the stamp, so the memory read below costs
    # no extra daemon call. 12 hex is what a short id prints and 64 what a long one
    # is; anything else is not an id. "Id" is quoted because the JSON has other keys
    # ending in Id (EndpointID), and the leading quote is what excludes them.
    CID="$(printf '%s' "$CBODY" | tr ',' '\n' \
      | sed -n "s/.*\"Id\":\"\([0-9a-f]\{12,64\}\)\".*/\1/p" | head -1)"
    if [ -n "$CID" ]; then NOW_IDS="$NOW_IDS $c:$CID"; fi
    SEENC=$((SEENC + 1))
    [ "$CST" = "running" ] && RUNC=$((RUNC + 1))
    # Docker writes nanoseconds; a second-resolution stamp is what both the
    # comparison below and the trim need ("0001-01-01T00:00:00Z" included).
    NOW_STAMPS="$NOW_STAMPS $c:$(printf '%s' "$CSA" | cut -c1-19)Z"
  done
  RUNNING="$RUNC"
  SEEN="$SEENC"
fi

# ── 5. what the last sample said, and what changed since ─────────────────────
P_PING="$(prev_val ping)"
P_DS="$(prev_val daemon_start)"
P_DOWN="$(prev_val down_since)"
is_int "$P_DOWN" || P_DOWN=0
P_STAMPS="$(prev_val stamps)"
P_IDS="$(prev_val container_ids)"
P_RECLAIM="$(prev_val reclaim_scans)"
P_EV_AT="$(prev_val ev_at)"
is_int "$P_EV_AT" || P_EV_AT=0
P_EV_KIND="$(prev_val ev_kind)"
P_EV_DARK="$(prev_val ev_dark_s)"
P_EV_STAMPS="$(prev_val ev_stamps)"
P_EV_LR="$(prev_val ev_live_restore)"
P_EV_ENGINE="$(prev_val ev_server_version)"
P_EV_OPEN="$(prev_val ev_open)"
is_int "$P_EV_OPEN" || P_EV_OPEN=0

# An unreadable tick must not erase the fingerprints the next comparison needs,
# and must not pretend every container is down: carry the stamps, blank the
# counts, and let the light read "unknown" out of an unknown.
if [ "$PING" = ok ]; then
  STAMPS="$(printf '%s' "$NOW_STAMPS" | sed 's/^ //')"
  STAMPS_READ=1
else
  STAMPS="$P_STAMPS"
  STAMPS_READ=0
fi

# Same rule for the container ids, and for the same reason: a cgroup directory is
# named by an id, so an unreadable tick that lost the ids would report "using no
# memory" for a stack that is merely not answering the socket right now. Carrying
# them means the memory line survives a daemon outage — which is the point of 2b.
# A state file written before this field existed carries nothing, so the first
# dark tick after an upgrade prints unknown instead of a guess.
if [ "$PING" = ok ]; then
  IDS="$(printf '%s' "$NOW_IDS" | sed 's/^ //')"
else
  IDS="$P_IDS"
fi

# pgscan_direct_normal is cumulative and resets at boot, so only a forward move is
# a rate. A counter that went backwards means the host rebooted (or the previous
# sample never read it), which is unknown — never a negative number on a page, and
# never a confident zero.
if [ "$RECLAIM" != unknown ] && [ -n "$P_RECLAIM" ] && is_int "$P_RECLAIM" \
   && [ "$RECLAIM" -ge "$P_RECLAIM" ]; then
  RECLAIM_DELTA=$((RECLAIM - P_RECLAIM))
fi

# ── 5b. what each ERP container has actually reached, from its cgroup ──────────
# Current, all-time peak, declared limit, and the number of times the kernel
# refused it. Only the ids decide this, not the daemon, which is why it runs after
# the carry-forward above rather than inside section 4: during an outage the cgroup
# directory is still there and still the most useful thing on the box.
#
# `limit` and `failcnt` go in the LOG only, not the state: a limit barely changes
# and a failcnt is meaningless without the one before it, so they are trend data.
# `now` and `peak` are state, because the light may one day print them.
MEM_NOW=""
MEM_PEAK=""
MEM_COMPACT=""
MEM_HIGH=""
# Did the cgroup tree yield ANY per-container number? This is NOT MEM_ANY, which also
# counts the host fields: when only /proc is readable the pressure series must still be
# written, but mem_now/mem_peak must not become `care-db:unknown care-api:unknown …` —
# a consumer that splits those fields would read four measurements of nothing. One
# unreadable container among readable ones DOES keep its own `unknown` entry, because
# there the absence is a fact about that container.
CG_ANY=0
for c in $CONTAINERS; do
  cid="$(printf '%s\n' "$IDS" | tr ' ' '\n' | sed -n "s|^$c:||p" | head -1)"
  use="$(bytes_to_mb "$(cg_raw "$cid" memory.usage_in_bytes)")"
  peak="$(bytes_to_mb "$(cg_raw "$cid" memory.max_usage_in_bytes)")"
  lim="$(bytes_to_mb "$(cg_raw "$cid" memory.limit_in_bytes)")"
  fails="$(cg_raw "$cid" memory.failcnt)"
  [ -n "$fails" ] || fails=unknown
  # cgroup v1 prints 9223372036854771712 for "no limit" (measured at this box's
  # cgroup root on 2026-11-26, against a 16 GB MemTotal). Ten or more digits in a
  # MiB figure is that sentinel and not a ceiling, so it becomes 0 — the same word
  # `docker inspect` uses for an unpinned container. A real limit on this box
  # measures 3 digits (768 MB) or 4 (3 GB), nowhere near the cutoff.
  if is_int "$lim" && [ "${#lim}" -ge 10 ]; then lim=0; fi
  if [ "$use" != unknown ] || [ "$peak" != unknown ]; then CG_ANY=1; MEM_ANY=1; fi
  # Empty, not 0, until a peak has actually been read: "the largest container
  # peaked at 0 MB" is a confident lie about a host whose cgroup tree is unreadable.
  if is_int "$peak" && { [ -z "$MEM_HIGH" ] || [ "$peak" -gt "$MEM_HIGH" ]; }; then
    MEM_HIGH="$peak"
  fi
  MEM_NOW="$MEM_NOW $c:$use"
  MEM_PEAK="$MEM_PEAK $c:$peak"
  MEM_COMPACT="$MEM_COMPACT $c=$use/$peak/$lim/$fails"
done
MEM_NOW="$(printf '%s' "$MEM_NOW" | sed 's/^ //')"
MEM_PEAK="$(printf '%s' "$MEM_PEAK" | sed 's/^ //')"
MEM_COMPACT="$(printf '%s' "$MEM_COMPACT" | sed 's/^ //')"
# NOTHING read is not the same as four unknowns. The list form is kept whenever at
# least one container answered, so a per-container gap stays visible.
if [ "$CG_ANY" -ne 1 ]; then
  MEM_NOW=unknown
  MEM_PEAK=unknown
  MEM_COMPACT=none
fi
[ -n "$MEM_HIGH" ] || MEM_HIGH=unknown
[ -n "$IDS" ] || IDS=unknown

DOWN_SINCE="$P_DOWN"
EV_AT="$P_EV_AT"
EV_KIND="$P_EV_KIND"
EV_DARK="$P_EV_DARK"
EV_STAMPS="$P_EV_STAMPS"
EV_LR="$P_EV_LR"
EV_ENGINE="$P_EV_ENGINE"
EV_OPEN="$P_EV_OPEN"
EVENT_NOTE="nothing to report"

# A daemon restart is a NEW pid-file mtime. Detectable whether or not the socket
# has come back, which is the difference between reporting a 35-minute outage at
# 08:30 and never reporting it at all.
DAEMON_MOVED=0
if [ -n "$P_DS" ] && [ "$P_DS" != "unknown" ] && [ "$DAEMON_START" != "unknown" ] \
   && [ "$DAEMON_START" != "$P_DS" ]; then
  DAEMON_MOVED=1
fi

stamp_changes() {
  # On a dark tick $STAMPS IS $P_STAMPS, carried forward so the NEXT readable
  # tick has something to compare against. Comparing those with each other would
  # print "0/4 changed" — a confident claim that no ERP container restarted,
  # made by a sample that could not look. Say unknown instead, which is what the
  # light already knows how to render honestly.
  if [ "$STAMPS_READ" -ne 1 ]; then printf 'unknown\n'; return; fi
  CHANGED_N=0
  COMPARED_N=0
  for n in $CONTAINERS; do
    before="$(printf '%s\n' "$P_STAMPS" | tr ' ' '\n' | sed -n "s|^$n:||p" | head -1)"
    after="$(printf '%s\n' "$STAMPS" | tr ' ' '\n' | sed -n "s|^$n:||p" | head -1)"
    [ -n "$before" ] || continue
    [ -n "$after" ] || continue
    [ "$after" = "err" ] && continue
    COMPARED_N=$((COMPARED_N + 1))
    [ "$before" != "$after" ] && CHANGED_N=$((CHANGED_N + 1))
  done
  if [ "$COMPARED_N" -eq 0 ]; then
    printf 'unknown\n'
  else
    printf '%s/%s\n' "$CHANGED_N" "$COMPARED_N"
  fi
}

if [ "$DAEMON_MOVED" -eq 1 ]; then
  # The daemon is a different process than the one the last tick saw.
  EV_AT="$DAEMON_START"
  if [ "$HOST_BOOT" != "unknown" ] && [ "$DAEMON_START" -ge "$HOST_BOOT" ] \
     && [ $((DAEMON_START - HOST_BOOT)) -le "$BOOT_WINDOW_S" ]; then
    EV_KIND=boot
  else
    EV_KIND=daemon
  fi
  if [ "$PING" = down ]; then
    # Caught mid-outage: the new daemon exists and already refuses to answer.
    EV_OPEN=1
    EV_DARK=unknown
    if [ "$P_DOWN" -gt 0 ] && [ "$NOW" -ge "$P_DOWN" ]; then
      DOWN_SINCE="$P_DOWN"
    else
      # Open the window at THIS tick, not at 0. A zero here would read as "no
      # window is open" on a sample whose own ping says down, and the page would
      # then report an outage with no outage clock — while the next tick, seeing
      # the same refusal, would date the window to five minutes later than it
      # began. $ev_at already carries the truer instant (the new daemon's start).
      DOWN_SINCE="$NOW"
    fi
    EVENT_NOTE="dockerd started $(iso_of "$DAEMON_START") and STILL does not answer"
  else
    EV_OPEN=0
    if [ "$P_DOWN" -gt 0 ] && [ "$NOW" -ge "$P_DOWN" ]; then
      EV_DARK=$((NOW - P_DOWN))
      DOWN_SINCE=0
    else
      # Nothing ever saw it refuse: it came back inside one tick, or the probe
      # was not running. Say unknown instead of inventing a duration of zero.
      EV_DARK=unknown
    fi
    EVENT_NOTE="dockerd restarted $(iso_of "$DAEMON_START")"
  fi
  EV_STAMPS="$(stamp_changes)"
  EV_LR="$LIVE_RESTORE"
  EV_ENGINE="$SERVER_VERSION"
elif [ "$PING" = down ]; then
  if [ "$DOWN_SINCE" -eq 0 ] || [ "$NOW" -lt "$DOWN_SINCE" ]; then DOWN_SINCE="$NOW"; fi
  EV_AT="$DOWN_SINCE"
  EV_OPEN=1
  EV_DARK=unknown
  if [ "$P_PING" = down ] && [ "$P_EV_OPEN" -eq 1 ]; then
    EVENT_NOTE="still not answering (open since $(iso_of "$DOWN_SINCE"))"
  else
    EV_KIND=stall
    EV_STAMPS="$(stamp_changes)"
    EV_LR="$LIVE_RESTORE"
    EV_ENGINE="$SERVER_VERSION"
    EVENT_NOTE="stopped answering $(iso_of "$DOWN_SINCE"), same daemon process so far"
  fi
elif [ "$PING" = ok ] && [ "$P_DOWN" -gt 0 ]; then
  # Answering again without the pid file moving: the daemon stalled and recovered
  # rather than restarting.
  EV_AT="$NOW"
  EV_KIND=stall
  EV_OPEN=0
  EV_DARK=$((NOW - P_DOWN))
  EV_STAMPS="$(stamp_changes)"
  EV_LR="$LIVE_RESTORE"
  EV_ENGINE="$SERVER_VERSION"
  DOWN_SINCE=0
  EVENT_NOTE="answering again after a window opened $(iso_of "$P_DOWN")"
elif [ "$PING" = unknown ]; then
  # Do not open or close an incident on a sample this host could not interpret.
  EVENT_NOTE="probe could not interpret the daemon (curl rc=$PING_RC); previous state kept"
else
  EVENT_NOTE="answering, no daemon change since the last tick"
fi

# ── 6. the incident ledger: one line per transition, capped, newest last ─────
NEW_EVENT=0
if [ "$DAEMON_MOVED" -eq 1 ]; then NEW_EVENT=1; fi
if [ "$PING" = down ] && [ "$P_PING" != "down" ]; then NEW_EVENT=1; fi
if [ "$PING" = ok ] && [ "$P_DOWN" -gt 0 ] && [ "$DAEMON_MOVED" -eq 0 ]; then NEW_EVENT=1; fi

if [ "$NEW_EVENT" -eq 1 ]; then
  # The pressure numbers ride on the incident line because that is the row anyone
  # reads after the fact, and the question they get asked about it is "what was the
  # box doing when this happened?" — which on 2026-11-26 was answerable only by
  # hand, four SSH probes deep, while the ERP was down.
  printf '%s kind=%s open=%s dark_s=%s live_restore=%s engine=%s stamps=%s ping_rc=%s avail=%s swap=%s load=%s reclaim_delta=%s\n' \
    "$(date '+%Y-%m-%d %H:%M:%S')" "${EV_KIND:-none}" "$EV_OPEN" "${EV_DARK:-unknown}" \
    "${EV_LR:-unknown}" "${EV_ENGINE:-unknown}" "${EV_STAMPS:-unknown}" "$PING_RC" \
    "$MEM_AVAIL_MB" "$SWAP_USED_MB" "$LOAD1" "$RECLAIM_DELTA" \
    >> "$EVENTS" 2>/dev/null || log "WARN — could not append to $EVENTS"
  tail -n "$EVENTS_KEEP" "$EVENTS" > "${EVENTS}.tmp.$$" 2>/dev/null \
    && mv -f "${EVENTS}.tmp.$$" "$EVENTS" 2>/dev/null \
    || rm -f "${EVENTS}.tmp.$$" 2>/dev/null
fi

# ── 6b. the memory sample: one line per tick, capped, newest last ────────────
# A LOG and not one more state field, because the question a memory bound has to be
# designed from is a rate over days — how close did it get, how often did the kernel
# refuse it — and $STATE only ever holds the last tick. Format:
#   <utc iso> avail=<MB> swap=<MB> load=<1min> scan=<pgscan_direct_normal> \
#     <name>=<currentMB>/<peakMB>/<limitMB>/<failcnt>   … one per container, or the
#     single word `none` when the cgroup tree gave nothing while /proc did
# Peak and failcnt are per container LIFE, so the line where they step DOWN to zero
# is the recreate itself: that is how the before/after of a deploy gets read without
# anyone standing in front of the box.
if [ "$MEM_ANY" -eq 1 ]; then
  printf '%s avail=%s swap=%s load=%s scan=%s %s\n' \
    "$(iso_of "$NOW")" "$MEM_AVAIL_MB" "$SWAP_USED_MB" "$LOAD1" "$RECLAIM" "$MEM_COMPACT" \
    >> "$MEM_LOG" 2>/dev/null || log "WARN — could not append to $MEM_LOG"
  tail -n "$MEM_KEEP" "$MEM_LOG" > "${MEM_LOG}.tmp.$$" 2>/dev/null \
    && mv -f "${MEM_LOG}.tmp.$$" "$MEM_LOG" 2>/dev/null \
    || rm -f "${MEM_LOG}.tmp.$$" 2>/dev/null
fi

# ── 7. write the sample, atomically ──────────────────────────────────────────
# care-api reads this while the ERP serves the clinic, so a reader must never see
# a half-written sample: build beside it, then rename over the top.
EV_AT_ISO=never
if [ "$EV_AT" -gt 0 ]; then EV_AT_ISO="$(iso_of "$EV_AT")"; fi

TMP_STATE="${STATE}.tmp.$$"
{
  printf 'at=%s\n' "$NOW"
  printf 'at_iso=%s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')"
  printf 'ping=%s\n' "$PING"
  printf 'ping_rc=%s\n' "$PING_RC"
  printf 'ping_http=%s\n' "${CODE:-unknown}"
  printf 'ping_ms=%s\n' "$PING_MS"
  printf 'daemon_start=%s\n' "$DAEMON_START"
  printf 'daemon_start_iso=%s\n' "$(iso_of "$DAEMON_START")"
  printf 'host_boot=%s\n' "$HOST_BOOT"
  printf 'down_since=%s\n' "$DOWN_SINCE"
  printf 'live_restore=%s\n' "$LIVE_RESTORE"
  printf 'live_restore_src=%s\n' "$LIVE_RESTORE_SRC"
  printf 'server_version=%s\n' "$SERVER_VERSION"
  printf 'containers_seen=%s\n' "$SEEN"
  printf 'containers_running=%s\n' "$RUNNING"
  printf 'stamps=%s\n' "$STAMPS"
  printf 'container_ids=%s\n' "$IDS"
  printf 'mem_avail_mb=%s\n' "$MEM_AVAIL_MB"
  printf 'mem_total_mb=%s\n' "$MEM_TOTAL_MB"
  printf 'swap_used_mb=%s\n' "$SWAP_USED_MB"
  printf 'load1=%s\n' "$LOAD1"
  printf 'reclaim_scans=%s\n' "$RECLAIM"
  printf 'reclaim_delta=%s\n' "$RECLAIM_DELTA"
  printf 'mem_now=%s\n' "$MEM_NOW"
  printf 'mem_peak=%s\n' "$MEM_PEAK"
  printf 'mem_highest_mb=%s\n' "$MEM_HIGH"
  printf 'ev_at=%s\n' "$EV_AT"
  printf 'ev_at_iso=%s\n' "$EV_AT_ISO"
  printf 'ev_kind=%s\n' "${EV_KIND:-none}"
  printf 'ev_open=%s\n' "$EV_OPEN"
  printf 'ev_dark_s=%s\n' "${EV_DARK:-unknown}"
  printf 'ev_stamps=%s\n' "${EV_STAMPS:-unknown}"
  printf 'ev_live_restore=%s\n' "${EV_LR:-unknown}"
  printf 'ev_server_version=%s\n' "${EV_ENGINE:-unknown}"
} > "$TMP_STATE" 2>/dev/null

if [ -s "$TMP_STATE" ] && mv -f "$TMP_STATE" "$STATE" 2>/dev/null; then
  :
else
  rm -f "$TMP_STATE" 2>/dev/null
  log "REFUSED — cannot write $STATE"
  exit 1
fi

log "ping=$PING rc=$PING_RC ${PING_MS}ms daemon=$(iso_of "$DAEMON_START") live_restore=$LIVE_RESTORE down_since=$DOWN_SINCE ev=${EV_KIND:-none}/open=$EV_OPEN/dark=${EV_DARK:-unknown}/stamps=${EV_STAMPS:-unknown} containers=${RUNNING}/${SEEN} mem=avail${MEM_AVAIL_MB}/swap${SWAP_USED_MB}/load${LOAD1}/peak${MEM_HIGH} — $EVENT_NOTE"

# Zero on a healthy tick AND on a daemon outage: cron mails a non-zero exit, and
# a dead daemon is not this script's failure. Non-zero here means the probe
# itself could not run, which is the only thing cron should shout about.
exit 0
