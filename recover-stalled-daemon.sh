#!/bin/sh
# =============================================================================
# recover-stalled-daemon.sh — the missing leg of the dockerd failure family
#
# WHY THIS EXISTS
#   Two production outages on this box had the same shape and neither could
#   repair itself, because the repair that exists assumes the daemon is alive:
#
#   2026-11-18  04:03-04:50 IST  dockerd wedged in D during a build; service DNS
#                                gone after the daemon came back; ERP 502.
#   2026-11-22  01:36:42 IST     dockerd restarted itself and did not finish
#                                starting for 61 m 15 s — /var/log/systemd.log
#                                logs `Started Docker Application Container
#                                Engine.` at 02:37:57. 37 minutes into that,
#                                with MainPID present, the socket accepting,
#                                `docker ps` given 150 s and returning zero
#                                bytes and the unit still `activating (start)`,
#                                it looked exactly like a daemon that never
#                                would, and this script's first version said it
#                                never had. The ERP went 502 in 0.06 s (nginx ->
#                                embedded DNS -> nothing), while care-api itself
#                                stayed up and kept its Postgres and Redis
#                                connections.
#
#   recover-after-daemon-restart.sh repairs the SECOND half of that — the lost
#   DNS — by restarting one service at a time until it is useful. It cannot
#   repair the FIRST half, because every action it takes goes through the docker
#   CLI, and the CLI was exactly what was dead. Measured on 2026-11-22: its
#   scheduled `--fix` run printed "▶ Diagnosing" at 01:40 and then nothing for
#   25 minutes, holding /tmp/care-recover.lock, so every later tick exited 3
#   ("another recovery holds the lock") and the clinic stayed down with a
#   watchdog running every five minutes. A watchdog that cannot act is a log.
#
# WHAT THIS ADDS
#   One decision, with a bound: if the daemon is not answering AND the ERP is
#   not answering AND this particular MainPID has been failing to finish
#   starting for longer than the daemon has ever legitimately taken, restart the
#   daemon unit — the one action that is not routed through the daemon — and
#   then hand off to recover-after-daemon-restart.sh --fix for the DNS repair.
#
#   The bound is not decoration, and it has to cover TWO different kinds of
#   start. A DELIBERATE `systemctl restart pkg-ContainerManager-dockerd.service`
#   was measured at 17 m 54 s (01:25:28 "start daemon.." → 01:43:44 "daemon is
#   ready") and once 33 m 04 s (11:32:46 → 12:05:50) before the unit reported
#   active, all of it NORMAL loading of 36 containers. An UNATTENDED start — the
#   daemon dying on its own with `main process exited, code=exited, status=2/
#   INVALIDARGUMENT` and systemd reviving it — was measured three times on
#   2026-11-22 in /var/log/systemd.log at 41 m 45 s, 61 m 15 s and 64 m 19 s, and
#   that death happens several times a week.
#
#   The old default bound of 2,400 s (40 min) sat BELOW the shortest of those
#   three. A scheduled `--act` tick at minute 45 of a legitimately-loading daemon
#   would therefore have called `systemctl restart` on a daemon that was 16
#   minutes from finishing, and reset an hour-long clock from zero — the exact
#   second all-container stop this paragraph already warns about from 2026-11-18.
#   The bound is now 4,500 s (75 min): the worst measured legitimate start,
#   3,859 s, plus the same 7-minute margin the old bound claimed (4,279 s),
#   rounded up. The leg is measured from the MainPID's own start, not from
#   wall-clock guesses.
#
#   THE SECOND BOUND, added 2026-11-30 because that leg only exists while a
#   MainPID exists. With no daemon process the old code left `age=0`, and
#   `0 < 4500` is true forever, so the script printed "Inside the load bound …
#   this is still a daemon that may finish" about a box with no daemon to finish —
#   in the very state the guard's rc=11 message sends a person to (measured
#   09:36:19 IST: `MainPID=0 Result=exit-code ExecMainStatus=2`). That is a wrong
#   reason with a harmless outcome only while systemd is reviving the unit, which
#   it did here inside 3 s (Restart=always, RestartUSec=2s). It is a silent
#   refusal when it is not: StartLimitBurst=3 inside StartLimitInterval=60s parks
#   the unit in `failed` with no process and auto-restart inhibited, and the
#   script would then decline forever during an outage that cannot self-clear.
#   So the two states get two bounds: DAEMON_STALL_BOUND_S (4,500 s) for a process
#   that is loading, DAEMON_ABSENT_BOUND_S (300 s) for the absence of one, timed
#   from the unit's own InactiveEnter monotonic tick — the only clock there is
#   when there is no process, and on the same ruler as /proc/uptime. If even that
#   is unreadable the script declines to guess rather than restart a loading
#   daemon from zero, which the paragraph above is all about.
#
# SAFETY
#   * Read-only by default. Run it with no arguments and it prints what it found
#     and what it would do; it changes nothing. `--act` is what mutates.
#   * In --act mode it refuses outright while a deploy holds /tmp/care-deploy.lock
#     or a recovery holds /tmp/care-recover.lock, so it can never race the guard
#     and can never restart a daemon underneath a build. Diagnosing reports the
#     same two locks and measures anyway, because the locks themselves are part
#     of what has to be seen.
#   * Takes /tmp/care-daemon.lock itself, with the pid inside the directory.
#   * Never `down`, never `-v`, never `rm`, never a volume, never .env. It
#     restarts one systemd unit and then calls the existing repair script;
#     containers are expected to survive with their original StartedAt, and the
#     hand-off script proves that rather than assuming it.
#   * At most one escalation per DAEMON_ESCALATE_COOLDOWN_S (default 3600),
#     stamped in the log directory, because a restart loop of a daemon that will
#     never come up is worse than one restart.
#   * The whole thing runs as root from DSM Task Scheduler; nothing here needs
#     credentials and nothing here reads secrets.
#
# USAGE
#   /volume1/docker/care-erp-github/recover-stalled-daemon.sh          # diagnose
#   /volume1/docker/care-erp-github/recover-stalled-daemon.sh --act    # escalate
#   Schedule as root, every 5 minutes, ONLY once the operator has agreed that an
#   unattended daemon restart is acceptable on this box. Until then run --act by
#   hand, on the phone, which is what this script was written to make unnecessary
#   at 02:00.
#
# EXIT CODES — an interface, because the scheduler reads them
#   0 nothing to do: the daemon answers (or the ERP is fine)
#   2 unknown argument
#   3 refused: a deploy or another recovery holds a lock
#   4 not this defect: the daemon answers, or is still inside its bound (the load
#     bound when a process exists, the absent bound when none does), or the absent
#     bound cannot be measured at all
#   5 the ERP is answering, so no escalation regardless of the daemon
#   6 --act was not given: the defect is present and diagnosis withheld it
#   7 escalation ran and the daemon answered, but the ERP is still not 200
#   8 escalation ran and the daemon never answered
# =============================================================================
set -eu

D="${DOCKER_BIN:-/usr/local/bin/docker}"
UNIT=pkg-ContainerManager-dockerd.service
WEB_CONTAINER=care-web
SOCK="${DOCKER_SOCKET:-/var/run/docker.sock}"
LOG_DIR="${DAEMON_LOG_DIR:-/volume1/docker/care-deploy-logs}"
RECOVER_SCRIPT="${DAEMON_RECOVER_SCRIPT:-/volume1/docker/care-erp-github/recover-after-daemon-restart.sh}"
BOUND_S="${DAEMON_STALL_BOUND_S:-4500}"
# The bound for the OTHER fault: no daemon process exists at all. See section 3.
ABSENT_S="${DAEMON_ABSENT_BOUND_S:-300}"
CLI_TIMEOUT_S="${DAEMON_CLI_TIMEOUT_S:-25}"
COOLDOWN_S="${DAEMON_ESCALATE_COOLDOWN_S:-3600}"
HOST_PORT="${DESK_PORT:-8888}"
# Seams for the harness, defaults identical to the absolute paths they replace.
PROC_DIR="${DAEMON_PROC_DIR:-/proc}"
LOCK_DIR="${DAEMON_LOCK_DIR:-/tmp}"

MODE=diagnose
case "${1:-}" in
  "") MODE=diagnose ;;
  --act|--escalate) MODE=act ;;
  -h|--help) sed -n '2,/^# =\{10,\}/p' "$0"; exit 0 ;;
  *) printf 'Unknown argument: %s (use --act, or nothing to diagnose)\n' "$1" >&2; exit 2 ;;
esac

BOLD=''; RED=''; GREEN=''; YELLOW=''; NC=''
if [ -t 1 ]; then BOLD=$(printf '\033[1m'); RED=$(printf '\033[31m')
  GREEN=$(printf '\033[32m'); YELLOW=$(printf '\033[33m'); NC=$(printf '\033[0m'); fi
info() { printf '%s>%s %s\n' "$BOLD" "$NC" "$*"; }
ok()   { printf '%s+%s %s\n' "$GREEN" "$NC" "$*"; }
warn() { printf '%s!%s %s\n' "$YELLOW" "$NC" "$*"; }

mkdir -p "$LOG_DIR" 2>/dev/null || true
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)"
LOG="$LOG_DIR/stalled-daemon-$RUN_ID.log"
# Prove the log is writable before anything depends on it. Every `say` below runs
# through tee, so an unwritable log directory would kill the script on its first
# line under `set -e` — and a watchdog that dies quietly looks exactly like a
# box that never needed it.
if ! ( : >> "$LOG" ) 2>/dev/null; then
  LOG="/tmp/stalled-daemon-$RUN_ID.log"
  printf '! %s is not writable by uid %s; logging to %s\n' "$LOG_DIR" "$(id -u)" "$LOG" >&2
fi
exec 3>&1
say() { printf '%s\n' "$*" | tee -a "$LOG" >&3; }

# ── Locks: never beside a deploy, never beside a recovery, never beside itself ─
# The two foreign locks STOP an escalation and only WARN a diagnosis. That split
# is deliberate: on 2026-11-22 the scheduled `--fix` run hung inside the dead CLI
# for the whole outage and left /tmp/care-recover.lock in place, so whoever
# arrived would have been refused by a lock held by a stuck process — refused
# without an answer, which is the worst outcome for the one script written to
# explain this fault.
for L in "$LOCK_DIR/care-deploy.lock" "$LOCK_DIR/care-recover.lock"; do
  if [ -d "$L" ]; then
    holder=$(cat "$L/pid" 2>/dev/null || echo unknown)
    if [ "$MODE" = act ]; then
      say "REFUSED — $L is held (pid $holder). A deploy and the DNS repair both go first, always. Doing nothing."
      exit 3
    fi
    warn "diagnosing anyway: $L is held by pid $holder (an --act run would refuse here)"
  fi
done
if ! mkdir "$LOCK_DIR/care-daemon.lock" 2>/dev/null; then
  say "REFUSED — another escalation holds $LOCK_DIR/care-daemon.lock (pid $(cat "$LOCK_DIR/care-daemon.lock/pid" 2>/dev/null || echo unknown)). Doing nothing."
  exit 3
fi
echo "$$" > "$LOCK_DIR/care-daemon.lock/pid"
trap 'rm -f "$LOCK_DIR/care-daemon.lock/pid"; rmdir "$LOCK_DIR/care-daemon.lock" 2>/dev/null || true' EXIT

say "==========================================================================="
say " recover-stalled-daemon  run=$RUN_ID  mode=$MODE  bound=${BOUND_S}s"
say " $(date)   load: $(cut -d' ' -f1-3 "$PROC_DIR/loadavg" 2>/dev/null || echo unreadable)"
say "==========================================================================="

# ── 1. Is the clinic down through the port the desk uses? ────────────────────
# This is the question that decides everything, and it is answered WITHOUT
# asking the daemon anything, so it still works while the daemon is wedged.
hz=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "http://127.0.0.1:${HOST_PORT}/api/healthz" || echo 000)
say " /api/healthz through 127.0.0.1:${HOST_PORT} -> $hz"
if [ "$hz" = "200" ]; then
  ok "The ERP is answering. This script has nothing to do, whatever the daemon is doing."
  exit 5
fi

# ── 2. Does the daemon serve? ───────────────────────────────────────────────
# Asked twice, because the two answers name different faults.
#
# The socket leg goes straight to the daemon's HTTP layer with curl, so it needs
# neither the docker binary nor the CLI's own locks. Measured 2026-11-22 02:14,
# while the unit was 37 min into a start: the connection was ACCEPTED and zero
# bytes came back in 8 s (curl rc=28). That is "the socket file and its backlog
# exist, the API never got to listen", which is a different thing from a missing
# socket, and it is the same signature the 2026-11-18 incident showed.
#
# The CLI leg is what every existing repair script depends on, so it is measured
# and reported separately. `timeout` is checked for first: BusyBox-derived DSM
# shells do not always carry it, and running the CLI untimed here would hang the
# watchdog — while a bare non-zero rc from a MISSING timeout would read as "the
# daemon does not answer" and escalate a daemon that was fine. Escalation
# therefore requires BOTH legs to fail; either one answering means no restart.
sock_code=$(curl -s -o /dev/null -w '%{http_code}' --max-time "$CLI_TIMEOUT_S" \
  --unix-socket "$SOCK" http://localhost/version 2>/dev/null || true)
[ -n "$sock_code" ] || sock_code=000
say " $SOCK -> http_code=$sock_code (200 = the API serves; 000 = accepted-and-silent or unusable)"

a=$(cut -d' ' -f1 "$PROC_DIR/uptime" | cut -d. -f1)
if command -v timeout >/dev/null 2>&1; then
  timeout "$CLI_TIMEOUT_S" "$D" version >/dev/null 2>&1 && cli_rc=0 || cli_rc=$?
else
  cli_rc=noexec
  say " docker version: SKIPPED, no timeout(1) on this box — an untimed CLI call here would hang the watchdog"
fi
b=$(cut -d' ' -f1 "$PROC_DIR/uptime" | cut -d. -f1)
say " docker version rc=$cli_rc after $((b-a))s (timeout ${CLI_TIMEOUT_S}s)"
if [ "$sock_code" = 200 ] || [ "$cli_rc" = 0 ]; then
  say " The daemon answers. The outage is therefore the DNS half, not this half."
  say " Hand-off: $RECOVER_SCRIPT --fix"
  if [ "$MODE" = act ]; then
    "$RECOVER_SCRIPT" --fix 2>&1 | tee -a "$LOG" >&3 || true
    hz2=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "http://127.0.0.1:${HOST_PORT}/api/healthz" || echo 000)
    say " after hand-off /api/healthz -> $hz2"
    [ "$hz2" = "200" ] && exit 0 || exit 7
  fi
  exit 4
fi

# ── 3. Is there a daemon process, and how long has it been failing? ──────────
# Two clocks, because there are two faults, and the old code had only one.
#
# (a) A MainPID EXISTS → the load bound, measured from the kernel's own start tick
#     for that pid, never from the unit's timestamp properties (those describe the
#     unit, not the process) and never from `ps`, which on DSM omits container
#     processes.
# (b) No MainPID → NOTHING IS LOADING, so the load bound has nothing to measure.
#     `age=0` there is not a young daemon, it is the absence of one, and
#     `[ 0 -lt 4500 ]` is true forever — which is exactly how this script failed
#     the operator who followed its own rc=11 instructions. Measured live on
#     2026-11-30: the guard logged `MainPID=0 Result=exit-code ExecMainStatus=2`
#     at 09:36:19 and told him to run this script, while systemd had already
#     stamped ActiveExit 09:36:18, InactiveEnter 09:36:21 and a fresh MainPID
#     inside those 3 s (Restart=always, RestartUSec=2s). The script would have
#     printed "Inside the load bound: 0s < 4500s … this is still a daemon that may
#     finish" about a box with no daemon at all.
#
#     A revival that fast needs only a short bound to wait out, but it is not
#     guaranteed: StartLimitBurst=3 inside StartLimitInterval=60s means three
#     deaths in a minute parks the unit in `failed` with MainPID=0 permanently and
#     auto-restart inhibited — an outage that never self-clears, and the one the
#     old code therefore never escalated. For (b) the only clock that exists is
#     the unit's own InactiveEnterTimestampMonotonic, which this systemd reports
#     (measured 2026-11-30: 97195475035 µs) on the same monotonic ruler as
#     /proc/uptime.
pid=$(systemctl show "$UNIT" -p MainPID 2>/dev/null | cut -d= -f2)
present=1
{ [ -n "$pid" ] && [ "$pid" != 0 ] && [ -r "$PROC_DIR/$pid/stat" ]; } || present=0
if [ "$present" = 1 ]; then
  age=$(awk -v now="$b" '{print now - int($22/100)}' "$PROC_DIR/$pid/stat" 2>/dev/null || echo 0)
  bound=$BOUND_S
else
  ie=$(systemctl show "$UNIT" -p InactiveEnterTimestampMonotonic 2>/dev/null | cut -d= -f2)
  case "$ie" in
    ''|*[!0-9]*)
      # No clock, so no verdict. A guessed age here is how an hour-long legitimate
      # load gets restarted from zero, which this script's own header calls the
      # worst outcome in the family.
      warn "No MainPID and no readable InactiveEnterTimestampMonotonic, so how long the unit has been without a process cannot be measured. Not escalating on a guess."
      say " Hand-off: read systemctl status $UNIT as root. Full log: $LOG"
      exit 4
      ;;
  esac
  age=$(awk -v now="$b" -v t="$ie" 'BEGIN{d=now-int(t/1000000); if (d<0) d=0; print d}')
  bound=$ABSENT_S
fi
state=$(cut -d' ' -f3 "$PROC_DIR/$pid/stat" 2>/dev/null || echo none)
cpu=$(awk '{print int(($14+$15)/100)"s"}' "$PROC_DIR/$pid/stat" 2>/dev/null || echo '?')
unit=$(systemctl show "$UNIT" -p ActiveState -p SubState -p Result 2>/dev/null | tr '\n' ' ')
say " daemon MainPID=${pid:-none} present=$present state=$state age=${age}s bound=${bound}s cpuAccumulated=$cpu  [$unit]"
# cpuAccumulated is printed because it is the only cheap way to tell "loading"
# from "wedged" after the fact: a daemon working through 36 containers keeps
# adding system time, a daemon blocked on one syscall does not. On 2026-11-22 it
# went 20s at 16 min to 37s at 30 min — progressing, so the bound was right to wait.
if [ "$age" -lt "$bound" ]; then
  if [ "$present" = 1 ]; then
    say " Inside the load bound: ${age}s < ${BOUND_S}s. Measured legitimate starts are 18-33 min after a deliberate restart and up to 64m19s after an unattended crash, so this is still a daemon that may finish. Doing nothing."
  else
    say " Inside the absent bound: ${age}s < ${ABSENT_S}s with no daemon process. That is not a load to wait out, it is the gap Restart=always/RestartUSec=2s closes by itself (measured 3 s on 2026-11-30), and a unit left failed past this bound is the one systemd will not revive. Doing nothing."
  fi
  exit 4
fi

# ── 4. One escalation per cooldown ──────────────────────────────────────────
STAMP="$LOG_DIR/stalled-daemon-last-escalation"
if [ -f "$STAMP" ]; then
  last=$(cat "$STAMP" 2>/dev/null || echo 0)
  since=$(awk -v n=$(date +%s) -v l="$last" 'BEGIN{print n-l}')
  if [ "$since" -lt "$COOLDOWN_S" ]; then
    say " Already escalated ${since}s ago (cooldown ${COOLDOWN_S}s). A restart loop of a daemon that will not come up is worse than one restart. Doing nothing."
    exit 4
  fi
fi

# ── 5. The escalation ───────────────────────────────────────────────────────
if [ "$present" = 1 ]; then
  warn "CONFIRMED: the clinic is down through the desk port, the daemon does not answer, and MainPID $pid has been failing to finish starting for ${age}s (> the ${BOUND_S}s load bound)."
  say " What it would do:  systemctl restart $UNIT    # expect 18-33 min of silence; that is the load, not a hang"
else
  warn "CONFIRMED: the clinic is down through the desk port and the unit has had NO daemon process for ${age}s (> the ${ABSENT_S}s absent bound). This is not a slow start — nothing is starting, so systemd has hit StartLimitBurst=3/60s or the unit is failed and auto-restart is inhibited."
  say " What it would do:  systemctl restart $UNIT    # clears the failed state and starts one; expect 18-33 min of load after it"
fi
say " Then:             $RECOVER_SCRIPT --fix        # the container-DNS repair"
if [ "$MODE" != act ]; then
  say " Withheld because this run is diagnose-only. To act:  $0 --act"
  exit 6
fi

info "Restarting $UNIT (this is silent for tens of minutes by measurement; do not interrupt it)"
restart_rc=0
timeout 3000 systemctl restart "$UNIT" 2>&1 | tee -a "$LOG" >&3 || restart_rc=$?
date +%s > "$STAMP"
say " systemctl restart rc=$restart_rc at $(date)"

info "Waiting for the daemon to answer"
waited=0
# This 2,400 is not the load bound, and it stays where it is: the start being
# waited for here is one this script just asked for, measured at 17 m 54 s and
# 33 m 04 s, so 40 minutes is that path plus the same 7-minute margin. The
# 4,500 s bound above is for a start nobody asked for.
while [ "$waited" -lt 2400 ]; do
  timeout "$CLI_TIMEOUT_S" "$D" ps -q >/dev/null 2>&1 && break
  sleep 20; waited=$((waited+20))
done
if ! timeout "$CLI_TIMEOUT_S" "$D" ps -q >/dev/null 2>&1; then
  say " The daemon still does not answer after the restart. Stopping here: nothing else this script can do is safe, and the box now needs a person. Full log: $LOG"
  exit 8
fi
ok "The daemon answers again (waited ${waited}s)."

info "Handing off the DNS repair"
"$RECOVER_SCRIPT" --fix 2>&1 | tee -a "$LOG" >&3 || warn "hand-off exited $?"
hz3=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "http://127.0.0.1:${HOST_PORT}/api/healthz" || echo 000)
say " final /api/healthz -> $hz3"
if [ "$hz3" = "200" ]; then
  ok "ERP answering on the desk port. Containers were never stopped by this script."
  exit 0
fi
say " The daemon is back but the ERP is still not answering ($hz3). That is a different fault than the one this script escalates for; diagnose with $RECOVER_SCRIPT and read $LOG"
exit 7
