#!/bin/sh
# =============================================================================
# CARE ERP — unattended guard for the post-daemon-restart recovery (Synology)
# Dr. Abinash Kumar, Care Diagnostics, Deoghar
# =============================================================================
# WHAT THIS IS
#   recover-after-daemon-restart.sh repairs the ERP after dockerd restarts, but
#   someone has to run it. Measured 2026-11-12: the daemon took 34 m 49 s to come
#   back (21:26:59 -> 22:01:48) and the repair itself took 2 m 02 s (FIX_RC=0 at
#   22:03:50). Every one of the five incidents happened after clinic close —
#   21:03, 21:37, 02:21, 00:04, 01:42 — so a guard that fires every few minutes
#   finishes long before the first staff member arrives at 08:30, and the desk
#   never sees the outage at all.
#
#   This wrapper is deliberately NOT the recovery logic. That script is audited,
#   mutation-proven and merged (PR #1342); it already refuses to restart anything
#   unless it can PROVE the defect (ERP not answering AND a service name that does
#   not resolve), so calling it blindly every 5 minutes is a no-op on a healthy
#   clinic — it exits 0 after three curls, one per door the desk actually opens
#   (/api/healthz for the ERP, /dicom-web for the viewer, /api/health for HOPE).
#
# WHY IT DISARMS ITSELF
#   The one thing an unattended mutator must not do is retry a failed mutation
#   forever. If the recovery runs and then fails — the restart itself fails (5),
#   a service never becomes useful (6), care-db changed identity or volume (7),
#   or the ERP never answers (8) — then the clinic has a problem that restarting
#   containers does not solve, quite possibly a damaged database. Retrying that
#   every 5 minutes would bounce the database all night. So codes 5-8 stop the
#   guard until a human acknowledges it.
#
#   Codes that do NOT disarm, because no mutation happened and none is due:
#     0 healthy (or recovered)      3 a deploy holds the lock
#     4 a different outage          9 the DNS probe itself could not run
#    10 only --check ever returns this
#    11 the daemon does not serve — see below, this one is the loud one
#    12 the ERP recovered and the imaging viewer did not — see below, this one
#       is loud for exactly the same reason and must never disarm the ERP half
#    13 the HOPE bill desk is down on its own leg — same rule as 12, see below
#
#   WHY rc=13 IS NOT IN THE DISARM SET EITHER
#   HOPE is the third stack on this daemon, and since 2026-11-29 the recovery
#   script repairs it too: hope_hospital_db is restarted when the app can no
#   longer resolve the name `postgres`, which is the same alias loss in a
#   different compose project. It came from a real morning — dockerd restarted at
#   01:00 and again at 01:45, both HOPE containers survived under live-restore,
#   the desk reported its own database unreachable, and no script in this family
#   knew to touch it, so it stayed down until a person looked at 08:30. If a HOPE
#   restart failing disarmed this guard, the next DNS fault on the CARE clinic
#   would find the guard switched off — the same mistake rc=12 avoids for the
#   viewer. Note the code HOPE can never produce: 7. Even when the HOPE database
#   looks recreated, this leg reports 13, because the disarm set is written
#   around CARE's database and the HOPE leg does not touch it.
#
#   WHY rc=12 IS NOT IN THE DISARM SET
#   The recovery script now probes the PACS viewer's own /dicom-web leg, because
#   its old line "PACS is reached by IP, so it is not affected" was measured
#   false: care-ohif's nginx logged 666 "could not be resolved" lines in one
#   15-minute window and 590 in another, while the ERP and the PACS were failing
#   on different clocks. If a viewer that will not load disarmed this guard, the
#   next DNS fault on the billing desk would find the guard switched off — and
#   the disarm set exists to stop retries against a damaged DATABASE, which a
#   viewer restart cannot damage. So 12 is reported and logged and left for a
#   person, and the guard keeps running.
#
#   WHY rc=4 WAS NOT A DEAD END AFTER 2026-11-26
#   For 40 minutes at 03:00 IST the guard printed exactly this line — "a
#   different reason", with no reason in it — while the clinic was data-dead. The
#   reason was addressing, not DNS: care-db and care-redis had been recreated
#   outside compose and landed on each other's pinned addresses, so the API's
#   /etc/hosts pointed at the wrong machine, every service NAME still resolved,
#   and the only honest line in the whole stack was /api/healthz answering 503
#   {"status":"degraded","db":"unreachable"}. The recovery script now reads that
#   body on the rc=4 path and prints the pinned/live table with the compose
#   commands that heal it. Exit stays 4 — printing the diagnosis is the change,
#   not taking a new action: recreating the clinic database unattended is a way
#   to lose patient data, which is what disarming this guard exists to prevent.
#
#   WHAT THIS GUARD ACTUALLY DID ON 2026-11-22, and why rc=11 exists
#   The paragraph this one replaces claimed that when the docker socket does not
#   answer the script "reports UNKNOWN and exits 9 without touching anything".
#   That was a description of the code as written on 2026-11-12, and it was not
#   what happened at 01:40 on 2026-11-22: the script's Step 2 began with an
#   UNTIMED `docker inspect`, the daemon accepted the connection and never
#   replied, and the run therefore printed "▶ Diagnosing" and hung for the whole
#   outage — 50 minutes, holding /tmp/care-recover.lock, so every following tick
#   of this guard was refused by a lock whose holder was already a zombie of the
#   dead CLI. Measured with the same call given a 30 s bound: rc=124, zero bytes.
#   Nothing was logged here all night, which is how a guard reads when it is not
#   running. The script now probes the daemon over the socket before it asks the
#   daemon anything, and exits 11 with the escalation named. rc=9 still means the
#   DNS probe could not run, which is only reachable while the daemon serves.
#
#   rc=11 is deliberately NOT a disarm: restarting the unit is the answer, and it
#   is the one action in this family that does not go through the daemon. It is
#   also not something this guard does, because it runs as root's scheduled job
#   and an unattended daemon restart belongs to the operator, not to a wrapper.
#   The line it prints is the whole decision, load bound included.
#
# WHY A RECURRING rc=3 IS LOUD
#   rc=3 is correct behaviour — never fight a running deploy. But the lock lives in
#   /tmp and its holder can die (found live 2026-11-12 22:19: a session took the
#   lock at 22:18:55, its pid was gone a minute later, and the log stopped growing).
#   A stale lock would then block recovery forever in complete silence, which is
#   worse than no guard at all. So the guard counts consecutive rc=3 and, past
#   LOCK_STUCK_AFTER, prints the exact command to clear it. It never clears a lock
#   it does not own, because
#   guessing wrong would let two mutators run at once.
#
#   WHY THE BOUND IS 20 TICKS AND NOT 6
#   6 was picked on the belief that no real deploy takes 30 minutes. That belief
#   is measured false on this box: deploy.sh holds the lock for the WHOLE build,
#   and the build is the slow part. Two deploys on 2026-11-29 — one starting
#   before 08:50 and one starting 12:34 — ran 14 consecutive blocked ticks (70
#   min) and more than 11 (55 min, still building when counted). At 6 the panel
#   calls that "stale lock, guard silently disabled" and goes red, so every
#   routine deploy spent its last hour lying about the guard while the clinic was
#   watching. 20 ticks = 100 min clears both measured runs with headroom and
#   still catches a genuinely orphaned lock inside two hours, which is the only
#   thing this bound is for.
#
# USAGE (as root, in DSM Task Scheduler — every 5 minutes)
#   /volume1/docker/care-erp-github/recover-guard.sh
#
#   That crontab path must be a SYMLINK into this checkout, not a copy of it, and
#   it has been on this box since 2026-11-13 00:13 IST. Same rule deploy.sh follows
#   (docs/CARE_ERP_DEPLOYMENT_RUNBOOK.md, "One-time conversion"), same reason: the
#   copy is a second, untracked copy of the recovery logic that nothing in a deploy
#   refreshes. Measured immediately before the conversion, the copy and this file
#   were byte-identical (md5 0b0f241cc53ed617955b21c2ce8a2b6f) — which is exactly
#   the state in which the next change to this script on main would silently never
#   reach cron, and the guard would go on reporting the exit codes of a version
#   nobody is reading. A symlink cannot drift.
#
#     cd /volume1/docker/care-erp-github
#     ln -sfn care-on-synology1/recover-guard.sh recover-guard.sh
#     ls -l recover-guard.sh                     # ends  -> care-on-synology1/recover-guard.sh
#     ls -l care-on-synology1/recover-guard.sh   # must be executable, or cron cannot run it
#
#   Keep the copy you replaced somewhere OUTSIDE the repository directory (the box
#   has it at /tmp/recover-guard.sh.copy-1345), so it cannot become a third script
#   or show up as a dirty checkout.
#
#   Re-arm after a disarmed failure, once you have looked:
#     touch /volume1/docker/care-deploy-logs/recover-guard-ack
#   Force one immediate attempt by hand (this is the same call the guard makes):
#     /volume1/docker/care-erp-github/recover-after-daemon-restart.sh --fix
#
#   SCRIPT below defaults to that sibling path, and it carries the same copy-vs-
#   checkout question — convert it the same way rather than hand-maintaining a
#   detached file:
#     ln -sfn care-on-synology1/recover-after-daemon-restart.sh recover-after-daemon-restart.sh
# =============================================================================

set -u

GUARD_DIR="${GUARD_DIR:-/volume1/docker/care-deploy-logs}"
SCRIPT="${SCRIPT:-/volume1/docker/care-erp-github/recover-after-daemon-restart.sh}"
STATE="${GUARD_DIR}/recover-guard-state"
ACK="${GUARD_DIR}/recover-guard-ack"
# 20 ticks at the 5-minute interval = 100 min. Measured 2026-11-29: a real
# deploy.sh run holds the lock 55-70 min, because the lock covers the build and
# not just the recreate. See WHY THE BOUND IS 20 TICKS AND NOT 6 above.
LOCK_STUCK_AFTER="${LOCK_STUCK_AFTER:-20}"

# The escalation script, as a path an operator can paste.
#
# rc=11 used to name a bare "recover-stalled-daemon.sh", and the operator who
# read it during the 2026-11-22 outage guessed the project root — where the
# file is not — and was told "No such file or directory" while the clinic was
# down. The script lives beside this one in the checkout, so resolve it from
# this file's own physical location (readlink -f follows the symlink the
# runbook installs) and print a path that exists.
GUARD_SELF="$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")"
GUARD_SELF_DIR="$(CDPATH= cd -- "$(dirname -- "$GUARD_SELF")" 2>/dev/null && pwd -P)" || GUARD_SELF_DIR=""
STALLED_DAEMON=""
for cand in \
  "${STALLED_DAEMON_SCRIPT:-}" \
  "${GUARD_SELF_DIR:-/nonexistent}/recover-stalled-daemon.sh" \
  "/volume1/docker/care-erp-github/care-on-synology1/recover-stalled-daemon.sh" \
  "/volume1/docker/care-erp-github/recover-stalled-daemon.sh"; do
  [ -n "$cand" ] || continue
  if [ -f "$cand" ]; then STALLED_DAEMON="$cand"; break; fi
done
[ -n "$STALLED_DAEMON" ] || STALLED_DAEMON="${GUARD_SELF_DIR:-/volume1/docker/care-erp-github}/recover-stalled-daemon.sh"

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

mkdir -p "$GUARD_DIR" 2>/dev/null || {
  log "REFUSED — cannot create $GUARD_DIR"
  exit 1
}

# ── dockerd's own words, caught inside the retention window ─────────────────
# journald on this box is VOLATILE and keeps 5-15 minutes, which is the entire
# reason nobody has ever read why the daemon died: by the time a person asks,
# the line `main process exited, code=exited, status=2/INVALIDARGUMENT` is gone
# and /var/log/systemd.log only shows that a new one started. This guard already
# runs every 5 minutes as root, so it is the one thing awake often enough to
# read the journal while the death text is still in it — and it needs no
# journald configuration change, which on DSM means no PackageCenter rewrite.
#
# It dumps only when ExecMainStartTimestamp has CHANGED, i.e. at the start of a
# new daemon instance: that is the moment the PREVIOUS instance's exit lines are
# still the newest thing the unit wrote. The first tick after this is installed
# records a baseline and dumps nothing, because a baseline journal is not a
# death record and would be read as one at 02:00.
#
# Everything here is read-only against the running system: journalctl reads,
# `> file` writes only inside this guard's own log directory, and a box with no
# journalctl, no systemctl or an unwritable directory logs one line and carries
# on guarding. Nothing in this block can stop a recovery from running.
DOCKERD_UNIT="${DOCKERD_UNIT:-pkg-ContainerManager-dockerd.service}"
JOURNAL_STAMP="$GUARD_DIR/dockerd-last-start-timestamp"
JOURNAL_KEEP="${JOURNAL_KEEP:-12}"
JOURNAL_DUMP_TIMEOUT="${JOURNAL_DUMP_TIMEOUT:-25}"

catch_dockerd_journal() {
  seen="$(systemctl show "$DOCKERD_UNIT" -p ExecMainStartTimestamp 2>/dev/null \
          | sed -n 's/^ExecMainStartTimestamp=//p')"
  if [ -z "$seen" ]; then
    log "JOURNAL — systemctl gave no ExecMainStartTimestamp for $DOCKERD_UNIT, so a new daemon start cannot be told apart. Skipping."
    return 0
  fi
  known="$(cat "$JOURNAL_STAMP" 2>/dev/null || true)"
  if [ "$known" != "$seen" ]; then
    if [ -z "$known" ]; then
      printf '%s\n' "$seen" > "$JOURNAL_STAMP" 2>/dev/null \
        || log "JOURNAL — cannot write $JOURNAL_STAMP; every tick will now look like a new daemon start."
      log "JOURNAL — baseline daemon start recorded ($seen); nothing dumped, because no death has been observed yet."
      return 0
    fi
    printf '%s\n' "$seen" > "$JOURNAL_STAMP" 2>/dev/null || true
    JOUT="$GUARD_DIR/dockerd-journal-$(date -u +%Y%m%dT%H%M%SZ).log"
    if command -v journalctl >/dev/null 2>&1; then
      if command -v timeout >/dev/null 2>&1; then
        timeout "$JOURNAL_DUMP_TIMEOUT" journalctl --no-pager -u "$DOCKERD_UNIT" > "$JOUT" 2>/dev/null || true
      else
        journalctl --no-pager -u "$DOCKERD_UNIT" > "$JOUT" 2>/dev/null || true
      fi
    else
      : > "$JOUT"
      log "JOURNAL — no journalctl on this host."
    fi
    if [ -s "$JOUT" ]; then
      log "JOURNAL — NEW dockerd start detected ($known -> $seen). Dumped $(wc -l < "$JOUT") lines of $DOCKERD_UNIT while the previous instance's own exit text is still inside the 5-15 min retention: $JOUT"
    else
      log "JOURNAL — NEW dockerd start detected ($known -> $seen) but journalctl returned nothing for $DOCKERD_UNIT; read /var/log/packages/ContainerManager.log instead."
    fi
    # Bound the directory: these are small text dumps, but a box that dies every
    # night for a month must not fill a volume with them. The glob is anchored to
    # this function's own filename prefix, so nothing else can be matched.
    for old in $(ls -1t "$GUARD_DIR"/dockerd-journal-*.log 2>/dev/null | tail -n +$((JOURNAL_KEEP + 1))); do
      rm -f "$old" 2>/dev/null || true
    done
  fi
  return 0
}
catch_dockerd_journal

# ── the LAN certificates' own expiry, read from the renewal job's record ─────
# WHY THIS LEG EXISTS WHEN A RENEWAL JOB ALREADY RUNS
# The renewal writes a verdict file, and its verdict is OK/FAIL — but FAIL means
# only "what nginx serves is not what is on disk". Look at how it is produced:
# `want` comes from the copied file, `got` from a live handshake, and `ok` is
# their string equality. If the Cloudflare token dies, acme.sh --renew changes
# nothing, the copy step copies the SAME old certificate, and installed still
# equals served, so the record reads hope.caredeoghar.com=OK(4 d) and every
# human who has ever looked at it saw OK. The number in the brackets is the
# whole signal and nothing was reading it. Measured 2026-11-29 on the live
# record: three names, all OK, all 89 d, written 2026-11-29 04:30 IST by the
# weekly DSM task — which is also the proof that the only thing between this
# clinic and an expired LAN certificate is a number nobody reads.
#
# WHY IT ALSO TIMES THE RECORD
# A record that says 89 d but is 60 days old is a claim about April. The job can
# stop without any light knowing: DSM rewrites /etc/crontab when a Task Scheduler
# entry is saved, and this same family already lost its guard that way twice. So
# the record's own age is a second, independent fact, and it is the one that
# catches a schedule that is simply gone.
#
# WHY THIS IS READ-ONLY AND CANNOT CHANGE rc
# Renewing a certificate is a mutation of the TLS material every desk PC is
# pinned to; doing it from a 5-minute root cron that also restarts containers
# would make an unattended cert swap a side effect of a database outage. So this
# block reads two files, writes one record, and never touches rc. A dead cert is
# a morning's work with a paste-ready command; it is not something to fix at 02:00
# while the daemon is also down.
#
# WHY IT RUNS BEFORE THE DISARM GATE
# The disarm block below exits 0 and stops the tick when the last recovery
# FAILED. That stop is about container restarts, and a certificate does not stop
# expiring because the guard is disarmed — the worst case of these two faults
# landing together is exactly the one where the guard has been off for a week and
# the cert is quietly at 3 d. Same reasoning as the journal dump above it.
CERT_DIR="${CERT_DIR:-/volume1/docker/hope-lan}"
RENEW_STATUS="${RENEW_STATUS:-$CERT_DIR/last-renew-status.txt}"
CERT_STATE="${CERT_STATE:-$GUARD_DIR/cert-freshness-state}"
# 21 d = three of the weekly cycles this box actually runs. The certificate
# itself lasts 90 d, so this is not "it expires soon" so much as "three renewal
# attempts have now failed and a person has to look at the token."
CERT_WARN_DAYS_LEFT="${CERT_WARN_DAYS_LEFT:-21}"
# 240 h = the weekly cycle plus 3 days of slack for a missed Sunday.
CERT_RECORD_STALE_HOURS="${CERT_RECORD_STALE_HOURS:-240}"

# One "name verdict days" row per certificate the renewal record scored.
#
# Field-split rather than a key=value map, and that is the load-bearing detail:
# the record writes the SAME name twice — hope.caredeoghar.com=OK(89 d) for the
# certificate and hope.caredeoghar.com=200 for the app answering through it — so
# a map keyed on the name takes whichever one it sees last and reports an HTTP
# status as an expiry verdict. Splitting on spaces keeps them apart because only
# the certificate token carries "=OK(" or "=FAIL(".
#
# It also fixes the trap the three names would otherwise set: caredeoghar.com is
# a suffix of hope.caredeoghar.com, so any substring search for the apex name
# finds the hope row first and would grade the wrong certificate. Whole-field
# comparison cannot make that mistake.
cert_rows() {
  awk '
    {
      for (f = 1; f <= NF; f++) {
        t = $f
        if (t !~ /=OK\(/ && t !~ /=FAIL\(/) continue
        eq = index(t, "=")
        if (eq < 2) continue
        name = substr(t, 1, eq - 1)
        verdict = (index(t, "=OK(") > 0) ? "OK" : "FAIL"
        n = t
        sub(/^.*=\(/, "", n)
        gsub(/[^0-9-]/, "", n)
        print name, verdict, (n == "" ? "unknown" : n)
      }
    }
  ' "$RENEW_STATUS" 2>/dev/null
}

catch_cert_freshness() {
  if [ ! -d "$CERT_DIR" ]; then
    # No hope-lan directory means this host never had the LAN certificate job,
    # which is a developer box or a fresh install — NOT an expired cert. Write
    # nothing, so the panel light says SKIPPED instead of inventing an alarm.
    return 0
  fi
  now="$(date +%s)"
  rows=""
  [ -f "$RENEW_STATUS" ] && rows="$(cert_rows)"

  # Read the last tick's verdict BEFORE this one replaces the file: "it went back
  # to ok" and "it has been ok for a fortnight" are the same silence otherwise,
  # and only the first one is worth a log line.
  was=""
  [ -f "$CERT_STATE" ] && was="$(sed -n 's/^status=//p' "$CERT_STATE" 2>/dev/null | head -1)"

  names="0"
  bad="0"
  min_days="unknown"
  if [ -n "$rows" ]; then
    # One pass answers all three questions the light asks: how many names were
    # scored, how many of them are unusable (FAIL, or the `unknown` days the
    # record writes when its own openssl handshake returned nothing), and the
    # shortest life among the ones that do carry a number.
    set -- $(printf '%s\n' "$rows" | awk '
      { n++
        if ($2 == "FAIL" || $3 == "unknown") b++
        if ($3 != "unknown" && (min == "" || $3 + 0 < min + 0)) min = $3 }
      END { printf "%d %d %s\n", n, b + 0, (min == "" ? "unknown" : min) }')
    names="${1:-0}"
    bad="${2:-0}"
    min_days="${3:-unknown}"
  fi

  # The record's own claim about when its cycle finished, because mtime moves if
  # the file is ever copied and this number is the difference between "the job
  # ran" and "the job exists". `date -d` is GNU and is proven on this box by the
  # renewal script itself, which could not compute days_left without it; when it
  # refuses, fall back to mtime and SAY which was used, so a reader is never
  # shown an age whose source they cannot tell.
  renew_iso="$(awk '
    { for (f = 1; f <= NF; f++)
        if (match($f, /[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z/)) {
          print substr($f, RSTART, RLENGTH); exit } }
  ' "$RENEW_STATUS" 2>/dev/null)"
  renew_at=""
  renew_src="unknown"
  if [ -n "$renew_iso" ]; then
    renew_at="$(date -d "$renew_iso" +%s 2>/dev/null || true)"
    [ -n "$renew_at" ] && renew_src="record"
  fi
  if [ -z "$renew_at" ]; then
    renew_at="$(stat -c %Y "$RENEW_STATUS" 2>/dev/null | head -1)"
    [ -n "$renew_at" ] && renew_src="mtime"
  fi
  case "$renew_at" in ''|*[!0-9]*) renew_at="" ;; esac

  age_h="unknown"
  [ -n "$renew_at" ] && age_h=$(( (now - renew_at + 3599) / 3600 ))
  # A record stamped in the future is a clock fault, not a fresh sample, and a
  # negative age would read as the freshest evidence on the page.
  [ "$age_h" != "unknown" ] && [ "$age_h" -lt 0 ] && age_h=0

  # One ordered pick, so a single word tells an operator which shape of file this
  # is — and no fault can hide behind another. The missing/broken record comes
  # first because there is no such thing as a healthy expiry number in a record
  # that was never written or names no certificate. `unknown-time` is its own
  # case: a record whose age cannot be established cannot be called fresh.
  #
  # The panel does not trust this word for its verdict; it recomputes from the
  # facts below, which is the same division the daemon probe uses with `ping`.
  status="ok"
  if [ ! -f "$RENEW_STATUS" ]; then
    status="no-record"
  elif [ "$names" = "0" ]; then
    status="no-verdicts"
  elif [ "$bad" != "0" ]; then
    status="bad-verdict"
  elif [ "$min_days" != "unknown" ] && [ "$min_days" -lt "$CERT_WARN_DAYS_LEFT" ]; then
    status="low-days"
  elif [ "$age_h" = "unknown" ]; then
    status="unknown-time"
  elif [ "$age_h" -gt "$CERT_RECORD_STALE_HOURS" ]; then
    status="stale-record"
  fi

  TMP="${CERT_STATE}.tmp.$$"
  {
    printf 'at=%s\n' "$now"
    printf 'status=%s\n' "$status"
    printf 'record=%s\n' "$RENEW_STATUS"
    printf 'renew_at=%s\n' "${renew_at:-0}"
    printf 'renew_at_src=%s\n' "$renew_src"
    printf 'renew_age_h=%s\n' "$age_h"
    printf 'names=%s\n' "$names"
    printf 'bad=%s\n' "$bad"
    printf 'min_days_left=%s\n' "$min_days"
    printf '%s\n' "$rows" | awk 'NF == 3 { printf "%s_verdict=%s\n%s_days_left=%s\n", $1, $2, $1, $3 }'
  } > "$TMP" 2>/dev/null
  if [ -s "$TMP" ] && mv -f "$TMP" "$CERT_STATE" 2>/dev/null; then
    :
  else
    rm -f "$TMP" 2>/dev/null
    log "CERT — cannot write $CERT_STATE, so the panel keeps its last verdict."
  fi

  # Loud only when something is wrong, plus once on the way back to ok: 288
  # identical healthy lines a day is how a log stops being read. `was` came from
  # the file before this tick replaced it, so a recovery is announced exactly
  # once instead of never.
  if [ "$status" != "ok" ]; then
    log "CERT — $status: shortest life ${min_days} d across $names name(s), record ${age_h} h old (source: $renew_src). A FAIL row means nginx serves something other than the file on disk, which is the DSM two-store trap; low days means the renewal has been silently not happening, because this job's OK/FAIL only compares installed against served and never reads acme.sh's exit code. To renew one name now as root: sh /volume1/docker/care-pacs/acme-host/acme.sh --home $CERT_DIR/acme.sh --renew -d <name> --ecc --force. Proof the schedule is alive at all: synoschedtask --get id=3, then tail -30 $CERT_DIR/renew.log"
  elif [ -n "$was" ] && [ "$was" != "ok" ]; then
    log "CERT — back to ok: shortest life ${min_days} d, record ${age_h} h old."
  fi
  return 0
}
catch_cert_freshness

# ── the static addresses this stack is supposed to run on ────────────────────
# WHY THIS LEG EXISTS
# docker-compose.override.yml pins each service's address and writes an /etc/hosts
# entry into each container, so a wedged dockerd cannot take Postgres, Redis or the
# api away from the ERP — its header carries the 2026-11-22 outage where nginx
# returned 502 for 27 minutes against a healthy container. Those pins exist only in
# the config compose RENDERS, and compose stops auto-loading that file the moment
# any -f is passed. Measured on the NAS 2026-11-30, both forms, same directory,
# counting config output:
#
#   docker compose -p care-erp-github config
#       → 4 ipv4_address, 4 extra_hosts blocks, 5 name→address entries
#   docker compose -p care-erp-github -f docker-compose.yml …
#       → 0, 0, 0
#
# Any command carrying -f has this defect, and this repository's own runbooks
# carried it in three places until this change. The one that actually bit was a
# hand-written script left in the deploy-logs directory —
# deploy-20261129T152615Z.sh, COMPOSE="$REPO/docker-compose.yml", seven -f uses —
# while deploy.sh's own dc() passes none, which is why the 11-26 containers kept
# their pins and the 11-29 ones lost theirs. The file can therefore be present,
# correct and committed while the RUNNING containers hold none of it, and nothing on
# the box says so: a care-api recreate at 21:19 on 2026-11-29 dropped every
# extra_hosts entry from care-api and care-web and the panel stayed green until the
# next daemon fault.
#
# WHY THE FILE AND NOT THE RENDER
# The expectation is read out of the override file itself rather than from `compose
# config`, because rendering costs a compose run against a daemon on a mirror this
# box measures at 82–87 % md2 utilisation, and the file is the thing a human edits.
# The live side is one timed `docker ps` plus one timed `docker inspect` per
# container. Every docker call here carries `timeout`, because the fault this guard
# exists for is a daemon that accepts the connection and never answers (rc=11 above)
# — an untimed call in a 5-minute tick would be the thing that stops the tick.
#
# Read-only, and it never touches rc. Applying a dropped pin means recreating the
# container, which is a clinic-hours decision, not a 02:00 one.
PIN_FILE="${PIN_FILE:-/volume1/docker/care-erp-github/care-on-synology1/docker-compose.override.yml}"
PIN_STATE="${PIN_STATE:-$GUARD_DIR/static-pins-state}"
PIN_PROJECT="${PIN_PROJECT:-care-erp-github}"
DOCKER_BIN="${DOCKER_BIN:-docker}"
# Same guard the journal dump above uses for the same reason: `timeout` is GNU
# coreutils, and a host without it must degrade to an untimed call rather than lose
# every docker invocation in this leg to command-not-found and report nothing.
if command -v timeout >/dev/null 2>&1; then
  pin_tmo() { timeout "$@"; }
else
  pin_tmo() { shift; "$@"; }
fi

# One `svc HOST name ip` or `svc IP - ip` row per declared pin.
#
# Block-style YAML only, which is the shape the file ships in. A flow-style rewrite
# (`networks: { default: { ipv4_address: … } }`) yields no rows, and the caller
# reports no-expectations instead of reading an empty list as a clean stack. The
# extra_hosts split takes the FIRST colon, so an IPv6 entry would land its address
# in the name slot and be counted as missing — no such entry exists today, and
# scripts/recoverGuardPinLeg.test.mjs pins the empty-file case.
pins_declared() {
  awk '
    /^services:[ \t]*$/ { ins = 1; next }
    # Any other column-0 key (`networks:`) closes the block. The regex requires a
    # character there, so blank lines between services do NOT — they matched a bare
    # negated-space test in an earlier draft and cut the parse after the first
    # service, which then graded 1 pin out of 10 and called the stack clean.
    ins && /^[^ \t]/     { ins = 0 }
    ins && /^  [A-Za-z0-9_-]+:[ \t]*$/ { svc = $1; sub(/:$/, "", svc); eh = 0; next }
    ins && /^    extra_hosts:/ { eh = 1; next }
    ins && eh && /^[ \t]+-[ \t]*/ {
      t = $0; sub(/^[ \t]+-[ \t]*/, "", t); gsub(/"/, "", t); gsub(/[ \t]+$/, "", t)
      c = index(t, ":")
      if (c > 1) print svc, "HOST", substr(t, 1, c - 1), substr(t, c + 1)
      next
    }
    ins && eh && !/^[ \t]+-[ \t]*/ { eh = 0 }
    ins && /^        ipv4_address:/ {
      t = $2; gsub(/"/, "", t)
      if (t ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) print svc, "IP", "-", t
    }
  ' "$PIN_FILE" 2>/dev/null
}

# The same four-field rows, rebuilt from what the containers actually hold, so the
# comparison below is one shape on both sides. Service names come from compose's own
# label rather than the container name, because `care-api` is an operator's naming
# choice while `api` is what the override file keys on.
pins_live() {
  while IFS='|' read -r cname svc state; do
    [ -n "$cname" ] || continue
    case "$svc" in ''|*[!A-Za-z0-9_-]*) continue ;; esac
    info="$(pin_tmo 20 "$DOCKER_BIN" inspect --format \
      '{{range .HostConfig.ExtraHosts}}{{.}} {{end}}|{{range $k,$v := .NetworkSettings.Networks}}{{if $v.IPAMConfig}}{{$v.IPAMConfig.IPv4Address}} {{end}}{{end}}' \
      "${cname#/}" 2>/dev/null)" || continue
    hosts="${info%%|*}"
    ipam="${info#*|}"
    for h in $hosts; do
      [ "$h" = "host-gateway" ] && continue
      c="${h%%:*}"; a="${h#*:}"
      [ "$c" != "$h" ] && printf '%s HOST %s %s\n' "$svc" "$c" "$a"
    done
    for ip in $ipam; do
      printf '%s IP - %s\n' "$svc" "$ip"
    done
  done <<EOF
$1
EOF
}

catch_static_pins() {
  now="$(date +%s)"
  # Last tick's verdict, read before this one replaces the file: "the pin came
  # back" and "it never left" are the same silence otherwise, and only the first
  # is worth a line in a log that is read during an incident.
  was=""
  [ -f "$PIN_STATE" ] && was="$(sed -n 's/^status=//p' "$PIN_STATE" 2>/dev/null | head -1)"

  status=""
  declared=""
  if [ ! -f "$PIN_FILE" ]; then
    status="no-file"
  else
    declared="$(pins_declared)"
    [ -z "$declared" ] && status="no-expectations"
  fi

  containers="0"
  live=""
  if [ -z "$status" ]; then
    live="$(pin_tmo 20 "$DOCKER_BIN" ps -a \
      --filter "label=com.docker.compose.project=$PIN_PROJECT" \
      --format '{{.Names}}|{{.Label "com.docker.compose.service"}}|{{.State}}' 2>/dev/null)"
    if [ -z "$live" ]; then
      # A daemon that answers nothing and a project that was never deployed look
      # the same from here, and neither is a pin fault — so this reaches the panel
      # as UNKNOWN rather than red.
      status="docker-unavailable"
    else
      containers="$(printf '%s\n' "$live" | grep -c '|')"
    fi
  fi

  rows="0"; missing="0"; wrong="0"; skipped="0"; stale="0"; miss_rows=""; wrong_rows=""; stale_rows=""
  if [ -z "$status" ]; then
    # Three sections through one join, split by sentinel lines rather than by files,
    # because the live side is built in a subshell: mode 0 collects the declared
    # rows, mode 1 which services have a container and whether it is up, mode 2 what
    # those containers actually hold.
    #
    # The middle section is what stops a permanent red, and it has to key on the
    # container's STATE rather than its existence. Measured on the NAS 2026-11-30,
    # the first tick this leg ever ran: care-db-patch-v2 and care-schema-verify are
    # "Exited (0) 10 days ago" with empty ExtraHosts, because they were created by
    # the one-off deploys that ran them and nobody deletes a stopped container. The
    # four services that actually answer for the clinic (api, web, db, redis) were
    # pinned correctly, and the record still read status=unpinned missing=2 — a red
    # tile for two helpers that cannot resolve anything while they are shut down.
    # So: a running container is graded, a stopped one is counted as `stale` and
    # named, and a service with no container at all is `skipped`. A stopped helper
    # is not free of the fault — `docker start` would bring it back unpinned — which
    # is why it is written out and shown rather than dropped. An actual-only entry
    # is never a fault: a container may hold a host the file does not declare.
    tally="$(printf '%s\n%s\n%s\n%s\n%s\n' \
        "$declared" '@@SERVICES' "$live" \
        '@@LIVE' "$(pins_live "$live")" | awk '
      NF == 1 && $1 == "@@SERVICES" { mode = 1; next }
      NF == 1 && $1 == "@@LIVE"     { mode = 2; next }
      mode == 1 && NF == 1 {
        split($1, q, "|")
        if (q[2] != "") { if (q[3] == "running") run[q[2]] = 1; else stopped[q[2]] = 1 }
        next
      }
      NF == 4 {
        k = $1 SUBSEP $2 SUBSEP $3
        if (mode == 0) { want[k] = $4; if (!(k in seen)) { seen[k] = 1; order[++n] = k } }
        else act[k] = $4
      }
      END {
        m = 0; w = 0; s = 0; t = 0; st = 0; mi = ""; wo = ""; si = ""
        for (i = 1; i <= n; i++) {
          k = order[i]
          split(k, p, SUBSEP)
          if (!(p[1] in run)) {
            if (p[1] in stopped) { st++; si = si (si == "" ? "" : ",") k } else { s++ }
            continue
          }
          t++
          if (!(k in act)) { m++; mi = mi (mi == "" ? "" : ",") k; continue }
          if (want[k] != act[k]) { w++; wo = wo (wo == "" ? "" : ",") k }
        }
        gsub(SUBSEP, "/", mi); gsub(SUBSEP, "/", wo); gsub(SUBSEP, "/", si)
        printf "%d %d %d %d %d\n%s\n%s\n%s\n", t, m, w, s, st, mi, wo, si
      }')"
    { IFS=' ' read -r rows missing wrong skipped stale; IFS= read -r miss_rows; IFS= read -r wrong_rows; IFS= read -r stale_rows; } <<TALLY
$tally
TALLY
    # A tally the awk never printed must not read as "0 declared pins", because zero
    # is the number that makes every verdict below pass. Non-numeric says so as its
    # own status.
    case "$rows$missing$wrong$skipped$stale" in
      ''|*[!0-9]*) status="no-tally"; rows=0; missing=0; wrong=0; skipped=0; stale=0; miss_rows=""; wrong_rows=""; stale_rows="" ;;
    esac
    if [ -z "$status" ]; then
      if [ "$missing" != "0" ]; then
        status="unpinned"
      elif [ "$wrong" != "0" ]; then
        status="wrong-address"
      elif [ "$rows" = "0" ]; then
        status="no-running-pins"
      else
        status="ok"
      fi
    fi
  fi

  TMP="${PIN_STATE}.tmp.$$"
  {
    printf 'at=%s\n' "$now"
    printf 'status=%s\n' "$status"
    printf 'file=%s\n' "$PIN_FILE"
    printf 'project=%s\n' "$PIN_PROJECT"
    printf 'containers=%s\n' "$containers"
    printf 'rows=%s\n' "$rows"
    printf 'skipped=%s\n' "$skipped"
    printf 'missing=%s\n' "$missing"
    printf 'wrong=%s\n' "$wrong"
    printf 'stale=%s\n' "$stale"
    printf 'missing_rows=%s\n' "$miss_rows"
    printf 'wrong_rows=%s\n' "$wrong_rows"
    printf 'stale_rows=%s\n' "$stale_rows"
  } > "$TMP" 2>/dev/null
  if [ -s "$TMP" ]; then
    mv -f "$TMP" "$PIN_STATE" 2>/dev/null || log "PINS — cannot write $PIN_STATE, so the panel keeps its last verdict."
  else
    rm -f "$TMP" 2>/dev/null
    log "PINS — cannot build $PIN_STATE, so the panel keeps its last verdict."
  fi

  if [ "$status" != "ok" ]; then
    log "PINS — $status: $missing of $rows graded pin(s) absent, $wrong with a different address, $skipped declared pin(s) skipped for services with no container, across $containers container(s) in project $PIN_PROJECT. A dropped pin means something ran compose with a -f argument, which stops docker-compose.override.yml being merged at all — the plain form is  docker compose -p $PIN_PROJECT up -d --no-deps api web, and that is the form deploy.sh uses. Live proof:  docker inspect --format '{{.HostConfig.ExtraHosts}}' care-api. What the gap costs: every service name is then resolved by Docker's embedded DNS, which dockerd itself serves, so the 2026-11-22 wedged-daemon 502 comes back."
  elif [ -n "$was" ] && [ "$was" != "ok" ]; then
    log "PINS — back to ok: all $rows graded pin(s) present across $containers container(s), $skipped declared pin(s) skipped for absent services."
  fi
  return 0
}
catch_static_pins

if [ ! -x "$SCRIPT" ]; then
  log "ERROR — $SCRIPT is missing or not executable; nothing to guard. Re-arm the task only after it is installed."
  exit 1
fi

last_rc=""
last_streak=0
if [ -f "$STATE" ]; then
  set -- $(cut -d' ' -f1-3 "$STATE" 2>/dev/null)
  last_rc="${1:-}"
  case "${3:-}" in ''|*[!0-9]*) last_streak=0 ;; *) last_streak="$3" ;; esac
fi

# A previous recovery that ran and FAILED stays failed until someone says so.
case "$last_rc" in
  5|6|7|8)
    if [ ! -e "$ACK" ]; then
      log "DISARMED — the last --fix exited $last_rc, so restarting containers is not the answer here. Skipped. Inspect, then: touch $ACK"
      exit 0
    fi
    log "acknowledged ($ACK exists) — attempting recovery again"
    ;;
esac

log "running $SCRIPT --fix"
"$SCRIPT" --fix
rc=$?

# rc=3 mutates nothing, so it is safe to repeat — but repeating it forever is how a
# stale lock silently disables this guard. Count the consecutive ones.
streak=0
[ "$rc" = "3" ] && streak=$((last_streak + 1))
printf '%s %s %s\n' "$rc" "$(date +%s)" "$streak" > "$STATE"

case "$rc" in
  0) log "rc=0 — healthy, or recovered" ;;
  3)
    log "rc=3 — a deploy holds the lock; nothing done (consecutive blocked ticks: $streak)"
    if [ "$streak" -ge "$LOCK_STUCK_AFTER" ]; then
      log "LOCK-STUCK — $streak ticks in a row blocked, which is past even the longest deploy measured on this box (70 min). Either a deploy is genuinely running or the lock is stale, and if it is stale this guard can no longer help the clinic. Its holder's pid is in /tmp/care-deploy.lock/pid; only if that pid is dead: rm -f /tmp/care-deploy.lock/pid && rmdir /tmp/care-deploy.lock"
    fi
    ;;
  4) log "rc=4 — the ERP is down for a DIFFERENT reason; this guard does not act on it. One of those reasons is now named in the recovery log: grep the newest recover-*.log in $GUARD_DIR for 'reports its DATABASE unreachable'. If it is there, every service name resolved but care-db and care-redis had been recreated outside compose and moved onto each other's pinned addresses, so the api dials Redis on 5432 and Postgres on 6379 while every tile reads Up (healthy). That log prints the pinned/live table and the compose commands that heal it; it does not run them, because recreating the clinic database is not an unattended job. Since 2026-11-29 the same rc=4 also covers the HOPE desk answering non-200 while its own service name still resolves — the log then prints both HOPE containers, the reverse lookup and the health body, and names its own logs instead of asking anyone to restart a working database." ;;
  9) log "rc=9 — the DNS probe could not run while the daemon serves; read the recovery log, no action taken" ;;
  11) log "rc=11 — THE DAEMON DOES NOT SERVE. Containers are up (live-restore) and the ERP is 502 from nginx's dead resolver; no script in this family can fix that, because all their actions go through the daemon. The one action that does not is a unit restart, and it is not unattended: as root run  $STALLED_DAEMON  (read-only: it prints the daemon's own age against its bound and what it would do), then  $STALLED_DAEMON --act  only past the bound. There are TWO bounds since 2026-11-30: 4,500 s for a MainPID that exists and is loading — deliberate restarts measure 18-33 min, unattended crash starts were measured at 41m45s, 61m15s and 64m19s, and escalating inside one of those restarts the hour-long clock from zero — and 300 s for the unit having NO process at all, which is not a load and never will finish. Measured 09:36:19 IST today: MainPID=0 with systemd stamping a fresh instance 3 s later. Daemon-journal dumps taken at each new start are in $GUARD_DIR. Recovery log in $GUARD_DIR" ;;
  12) log "rc=12 — the ERP is answering again but the PACS viewer still will not serve /dicom-web, so studies will not open. NOT disarmed: the billing desk is protected and this is not a database fault. Inside ${CLINIC_PEAK_HOURS_START:-08:00}–${CLINIC_PEAK_HOURS_END:-18:00} IST this guard does NOT restart Orthanc either, because a restart cuts a console push mid-exam — the recovery log prints the one command that does it by hand, and the first tick outside the window runs it alone. Read the imaging lines at the end of the recovery log, and docker logs --tail 80 care-ohif" ;;
  13) log "rc=13 — CARE is answering again but the HOPE bill desk will not serve ${HOPE_PROBE_PATH:-/api/health}, so its patients cannot be billed. NOT disarmed: this is HOPE's own leg, CARE's database was not touched, and the disarm set exists to stop retries against a damaged CARE database. The recovery log prints what hope_hospital_app can and cannot resolve, the reverse lookup that tells a missing alias from a dead network, and the container id plus volume name before and after — so it shows whether the restart happened and whether the ledger survived it. If it says the alias was NOT missing, this is not the defect and restarting the database would bounce a working one. Read the HOPE lines at the end of the newest recovery log in $GUARD_DIR, and  docker logs --tail 80 hope_hospital_app" ;;
  10) log "rc=10 — unexpected in fix mode" ;;
  5|6|7|8) log "rc=$rc — recovery ran and FAILED. Guard is DISARMED until $ACK exists." ;;
  *) log "rc=$rc — see the recovery log in $GUARD_DIR" ;;
esac

exit 0
