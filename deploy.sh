#!/bin/bash
# =============================================================================
# CARE ERP — production deployment (Synology)
# Dr. Abinash Kumar, Care Diagnostics, Deoghar
# =============================================================================
# WHAT THIS IS
#   The version-controlled source of the script the NAS runs. This file lives in
#   the repository; the command the operator types is a symlink to it:
#
#     /volume1/docker/care-erp-github/deploy.sh -> care-on-synology1/deploy.sh
#
#   So one command deploys the clinic:
#
#     /volume1/docker/care-erp-github/deploy.sh              # deploy origin/main
#     /volume1/docker/care-erp-github/deploy.sh --check      # rehearse, deploy nothing
#
# HOW IT PROTECTS THE CLINIC
#   1. Everything that can fail is decided BEFORE the containers are recreated,
#      because the recreate is the only downtime. The build comes first: a broken
#      vite build then costs a failed deploy, not a dead ERP.
#   2. Nothing is "rolled back" by moving Git. The previous version of this script
#      answered a failed migration with `git reset --hard HEAD~1`, which rewrote
#      the checkout while the containers were still running the images before it,
#      and threw away the commit being deployed (and HEAD~1 is not necessarily
#      that commit — squash merges make the count a lie). Here the checkout stays
#      where it is, the running images are pinned by tag BEFORE anything is
#      built, and every failure prints the exact commands to go back.
#   3. The database is never part of a deploy. This script never names the `db`
#      service, never passes `-v` or `down`, and proves afterwards that care-db is
#      the same container on the same volume it started with.
#   3b. The pins it declares are checked against the addresses the running
#      containers actually hold, before the checkout moves. An outage recovery that
#      recreates a container without compose never applies those pins: measured
#      2026-11-26, care-db and care-redis came back on each other's addresses while
#      every container reported healthy, so the api was dialling Redis on 5432 and
#      Postgres on 6379. This script still never starts the `db` service — it asks
#      what address each one holds, and stops the deploy when a peer is dialling a
#      different one, because recreating api and web (the only two this script
#      touches) can never move them back.
#   3c. The one protection a deploy can only give AFTER the cutover is the clinic's
#      link to HOPE. CARE dials `hope_hospital_app`, a name that resolves only on a
#      network both containers join, and an attach is a property of the container —
#      so recreating the api drops it and nothing said so. Measured 2026-11-28: 3
#      dead rows, `sent=0`, every one `getaddrinfo ENOTFOUND`, six days of callbacks
#      that never once arrived. The deploy now re-attaches the new container and
#      proves the name answers, then reports it in the banner. Warn-only, because a
#      network that will not join must not read as a failed deploy to a clinic that
#      is already serving the new commit. See hope_callback_link and runbook §14a.
#   4. Whether migrations are pending is answered by the migration script itself
#      (`care-db-patch-v2 --check`), not by a second guess in bash: same journal,
#      same directory, same two ledgers, same verdict. When nothing is pending the
#      migration container is not run; the checks are not.
#   5. It touches `.env` for exactly one key — GIT_COMMIT, which the build reads —
#      and it proves byte-for-byte that nothing else in that file moved before it
#      puts the new file in place. Nothing it reads from there is ever printed.
#
# BACKUP POLICY (why there is no pg_dump in here)
#   CARE runs on a persistent PostgreSQL volume and takes its own encrypted
#   nightly database backups, each one decrypt-verified and recorded in
#   backup_job_logs with a `backupProof=v1 … outcome=verified` marker. Re-dumping
#   ~600 MB before every routine code deploy would add minutes of I/O to a NAS
#   that also serves PACS, and would not make a code deploy any safer. So:
#     * code-only deploy              → no backup asked for
#     * pending migration changes the
#       schema                        → a VERIFIED backup within BACKUP_MAX_AGE_HOURS
#                                        (default 26) or the deploy stops
#     * pending migration DESTROYS
#       data (DROP/TRUNCATE/DELETE…)  → a VERIFIED backup within
#                                        FRESH_BACKUP_MAX_AGE_MINUTES (default 60)
#                                        AND an explicit --approve-destructive
#   6. The engine is asked whether it is listening BEFORE the build starts, and
#      the answer is timed rather than assumed. A build is the heaviest I/O this
#      box sees, and on 2026-11-18 one started into an already-stalled dockerd
#      took every container on the NAS down with it. `docker ps` that takes more
#      than DAEMON_MAX_MS, or never returns, stops the deploy before it can do
#      that — the threshold is measured from the daemon probe's own log, not
#      guessed (see Configuration below).
#   6b. The STORAGE under the engine is asked the same question, because the
#      latency arm alone cannot see the 22 Nov mechanism: dockerd was healthy
#      and slow-looking while the array underneath it had 2,324 I/Os queued and
#      53 of its threads sitting in D-state. Array queue depth, 1-minute load
#      and procs_blocked are read instantaneously; any of them over its ceiling
#      stops the deploy before the build is added to the queue. All three are
#      measured bands (see Configuration below), and `md2` %util is deliberately
#      NOT one of them because it reads ~100% in every calm sample too.
#
#   scripts/ops-preflight.mjs is the fuller read-only gate (identity, restore
#   evidence, credentials, disk) when an operator wants more than these.
#
# WHAT --CHECK CHANGES, AND WHY THAT IS THE HONEST ANSWER
#   It fast-forwards the checkout, because the migration files a deploy would
#   apply are bind-mounted from that checkout — there is no other way to read
#   them. It builds nothing, runs no migration, stops nothing and recreates
#   nothing. The running clinic is untouched; Git moves.
#
# RELATED: deploy-synology.sh (also in this repository) is the Container-Manager
#   era script: `git reset --hard` + `docker compose down` + `up -d --build` for
#   every service, which restarts Postgres too and costs the clinic more downtime
#   than a routine deploy needs. Use this one for routine deployments.
# =============================================================================

set -euo pipefail

# ssh on Synology starts a non-login shell whose PATH has no /usr/local/bin, so
# `docker` is simply absent and a probe would conclude the containers do not
# exist. Add the usual places — AFTER the inherited PATH, not before it: a
# binary the operator already resolves keeps winning. Measured on the clinic box
# 2026-11-11 (read-only): the inherited PATH is /usr/bin:/bin:/usr/sbin:/sbin,
# /usr/local/bin is the only new entry, and docker, git, curl, awk, date, sed,
# grep, tar, python3, node and psql each resolve to the same file either way.
# The ordering also matters here: the isolated tests (scripts/deployScript.test.mjs)
# put stubs for git, docker and curl first on PATH, and putting the real system
# directories ahead of them would make those tests drive the real binaries.
if [ -n "${PATH:-}" ]; then
  PATH="$PATH:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
else
  PATH="/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
fi
export PATH

# ── Configuration ────────────────────────────────────────────────────────────
DEPLOY_DIR="${DEPLOY_DIR:-/volume1/docker/care-erp-github/care-on-synology1}"
PROJECT_NAME="${PROJECT_NAME:-care-erp-github}"
LOG_DIR="${LOG_DIR:-/volume1/docker/care-deploy-logs}"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)"

API_CONTAINER="care-api"
WEB_CONTAINER="care-web"
DB_CONTAINER="care-db"
# care-redis is named here because the pin check below has to ask it what address
# it holds, and because its absence from this list is part of why the 26 Nov
# drift went unseen: nothing in this script ever referenced the cache container.
REDIS_CONTAINER="care-redis"
MIGRATE_CONTAINER="care-db-patch-v2"

# Time the ERP gets, after the containers are recreated, to answer for real.
HEALTH_TIMEOUT="${DEPLOY_HEALTH_TIMEOUT_SECONDS:-180}"
# Extra time /api/healthz gets on top of that. It answers 503 {"status":"starting"}
# while the app runs its in-process startup work — measured 54 s on a healthy boot —
# and the container healthcheck above cannot see that at all, because it probes
# /health, which reports build identity and ignores readiness. This must stay longer
# than STARTUP_DEADLINE_MS in artifacts/api-server/src/lib/startupState.ts, or the
# deploy gives up on a boot that is slow rather than broken; startupState.test.ts
# asserts the ordering across the two files.
READINESS_TIMEOUT="${DEPLOY_READINESS_TIMEOUT_SECONDS:-300}"
# How often that window is re-probed. A configurable interval, not a hard-coded
# `sleep 5`, because the harness in scripts/deployScript.test.mjs runs this script
# dozens of times per test run: with a 5 s floor the whole battery stopped being a
# test and became a wait, and a wait inside a synchronous spawn is a hang.
READINESS_POLL="${DEPLOY_READINESS_POLL_SECONDS:-5}"
# Backup freshness the schema gates insist on (see BACKUP POLICY above).
BACKUP_MAX_AGE_HOURS="${BACKUP_MAX_AGE_HOURS:-26}"
FRESH_BACKUP_MAX_AGE_MINUTES="${FRESH_BACKUP_MAX_AGE_MINUTES:-60}"

# Is the engine listening, before we hand it a build? The threshold is measured
# from the daemon probe's own log rather than guessed: 1,034 five-minute samples
# between 18 Nov 09:18 and 22 Nov 01:36 IST. 1,009 of them are calm readings and
# 959 of those answered `docker ps` within 330 ms (p50 30 ms, p90 59 ms), the
# worst calm reading in the entire log being 4,429 ms (21 Nov 18:40:15). The
# other 25 samples are storms: 5,180-87,119 ms, and twice the call did not
# return at all inside its sample (4,700,679 ms and 3,673,900 ms recorded — 78
# and 61 minutes of a daemon that was not answering). So 5,000 ms does not sit
# in the middle of a continuum: nothing in three and a half days of logging
# landed between 4,429 ms and 5,180 ms.
DAEMON_MAX_MS="${DEPLOY_DAEMON_MAX_MS:-5000}"
# The probe is itself bounded, because on a wedged engine `docker ps` is exactly
# the call that never returns: an unbounded check would hang the deploy in the
# same place this gate exists to stop it. 25 s is the reading the storm monitor
# already uses for this call on this box.
DAEMON_PROBE_SECONDS="${DEPLOY_DAEMON_PROBE_SECONDS:-25}"
# Reported, deliberately never enforced. MemAvailable was under 2,000 MB in 63
# samples on 21 Nov (1,546-1,982 MB, in five runs between 01:57 and 22:11 —
# 01:57-02:22, 15:30-15:35, 16:40, 17:15-21:05, 21:20-22:11, about 5.2 h of
# clock time inside them, a run being consecutive samples bridged across gaps of
# up to 10 minutes). In 40 of those samples the daemon answered
# `docker ps` within 400 ms, and in 54 within this gate's own 5,000 ms ceiling:
# the ERP was fine. A refusal there would have stopped legitimate deploys for
# an evening and taught the operator to reach for the override, which is how a
# gate dies. The 9 low-memory samples it would have caught are all storm
# minutes the latency arm already refuses, so memory adds no decision — only
# context, which is why the number is printed: a slow build then has a named
# cause instead of a guess afterwards.
DAEMON_MEM_WARN_MB="${DEPLOY_DAEMON_MEM_WARN_MB:-2000}"
# The seam that lets scripts/deployScript.test.mjs drive the line above: MSYS
# here has no /proc/meminfo, so the read is a path rather than a constant.
MEMINFO_PATH="${DEPLOY_MEMINFO_PATH:-/proc/meminfo}"
# ── The array arms, which is what the 22 Nov stalls actually looked like ──────
# The latency arm above measures the daemon's ANSWER. It cannot see the cause:
# dockerd blocks in D-state on a directory lock while the storage underneath it
# is queueing, and the thing that turns a queueing array into a daemon that does
# not serve is a build. Three readings separate the two states. Every band below
# names the file and the instrument it came from, because this block has been
# written with numbers in it that no file holds: a D-state count read out of a
# cumulative `dmesg | grep -c` column, a load median taken by a different rule
# than the percentiles beside it, a clinic-hours load peak of 5.61 that is in
# neither of the two files that logged that morning, "overnight storms" covering
# two samples that were not overnight, a queue ceiling whose whole defence against
# working hours was one 112-second band, and an `md2` %util column called
# permanently red when its own calm minutes are not. A ceiling built on a number
# that only ever grows, or that rounds the wrong way, or that was typed from
# memory, or that was measured by a sampler too sparse to see the thing it denies,
# is a ceiling nobody can defend when it refuses a deploy.
#
# All three are read by daemon_probe() below. The clinic-hours bands were captured
# on the NAS with the SAME awk expression the gate uses, so they are this
# instrument and not an approximation of it: 15 samples 8 s apart, 23 Nov
# 09:04:30-09:06:22 IST, while a host-side `/erp/` probe answered 200 in
# 0.312-0.430 ms in every sample but the first, which took 86 ms; and a longer one
# 53 s apart, 23 Nov 11:11:02-12:06:41 IST (tmp/field12-band.csv), which overturned
# a claim this block used to make and is set out under the queue arm:
#
#   queue depth — `/proc/diskstats` field 12 ("I/Os currently in progress", NF is
#   14 on this box's md lines), the busiest md* device, instantaneous:
#     clinic hours, 23 Nov 09:04-09:06 IST: 1,1,1,2,50,151,2,1,4,2,2,1,1,1,1 → peak 151
#     clinic hours, 23 Nov 11:11:02-12:06:41 IST, 53 s apart. The window is named
#     by its own end stamps rather than a row count because that sampler is still
#     running; the rows inside it cannot move. Median 1, 90th 48, 95th 134, max
#     386 — and TWO samples over the 200 ceiling inside a Monday clinic hour: 299
#     at 11:32:14 and 386 at 11:42:50, each with the sample before it and the
#     sample after it reading 1. Across that window every `/api/healthz` answered
#     200 in 9-30 ms and every `docker ps` in 19-50 ms, load1 stayed in
#     2.85-7.35 and procs_blocked in 0-3.
#     30 Oct onward, the window tmp/nas-io-watch.csv covers. Neither its row count
#     nor its end date is quoted here: that sampler is still running, so either one
#     is wrong by morning, and a ceiling defended by a number that silently rots is
#     not defended. Its first row is stamped 30 Oct 09:17:45 IST, and every figure
#     below is a stamped row like that one, which cannot move.
#     (tmp/nas-io-watch.csv; tmp/nas-io-sample.sh:44 emits s[2, 12], which is
#     field 12 of the md2 line, so the two instruments are the same one. That
#     script divides every byte delta by a hardcoded span = 6 while the two
#     stamps inside a row are 6, 7, 19 and 20 s apart, so read its MB columns as
#     nominal; `in_flight` is a single read of a counter and is exact):
#       highest value that stayed under the ceiling while the API was still
#       answering 200, counted to the same 23 Nov 15:15:00 IST instant every
#       census below is cut at: 147 — 23 Nov 07:30:41 IST, 689.1 MB read in the
#       6 s window, `/api/healthz` 200 in 2 ms. That instant is load-bearing
#       here and not tidiness: the first row after it to beat that peak is 151
#       at 23 Nov 16:30:21 IST, healthz still 200 in 2 ms, and a superlative
#       over a file the sampler is still appending to rots without telling
#       anyone that it has.
#       storms: 203 (30 Oct 20:31:57 IST, healthz 200 in 89 ms), 221 (23 Nov
#       04:30:28 IST, healthz 200 in 3 ms) and 2,324 (23 Nov 03:30:23 IST,
#       466.8 MB written across its 7 s window, healthz 200 in 2 ms)
#       187 (30 Oct 21:01:10 IST) is the other half of the same fact: that
#       minute was returning 502 in 5.3 s. High queue and a dead daemon are
#       correlated but neither implies the other at a single instant, which is
#       why the arm reads all three and names whichever it saw.
#     All three of those io-watch 200+ readings are outside the clinic's day, and
#     every row that file stamped into a working hour on 30 Oct — the only clinic
#     day in it that had finished when this block was written, on 23 Nov — reads
#     0-4. That was the whole clinic-hours evidence the shipped block had, and it
#     defended the ceiling with it: "against a routine peak of 151", which is one
#     112-second band, and nothing at all about a working hour. The ceiling has
#     since been met twice inside one working hour, on a box serving patients,
#     because a sampler whose rows sit tens of minutes apart cannot see a burst one
#     sample wide, and the 53-second band above is what such a burst looks like.
#     Set the instruments side by side, because the arithmetic is not
#     comfortable. This census is cut at 23 Nov 15:15:00 IST — an instant later
#     than every row the counts below are taken from, the newest of them
#     15:01:15 IST, and named because two of these five files are still being
#     written: a file
#     that is still growing can only be counted at a stated instant, and a
#     ceiling defended by a count that silently rots is not defended. Cut that
#     way, 908 rows across the five field-12 instruments carry a queue reading
#     and an ERP probe, seventeen sit over the ceiling, and `/api/healthz`
#     answered 200 on all seventeen. Three of the seventeen are the minute-long
#     io-watch rows — 2,324 (23 Nov 03:30:23 IST, in 2 ms), 221 (23 Nov
#     04:30:28 IST, in 3 ms) and 203 (30 Oct 20:31:57 IST, in 89 ms) — and the
#     other fourteen are the sample-wide bursts the next section names one at a
#     time, each with the row after it, so they are not written twice. Exactly
#     two of the 908 were not served, and both are 30 Oct minutes: 21:01:10,
#     queue 187, a 502 in 5.316 s, load1 104.58; and 21:30:23, queue 0, no
#     answer at all and instantly so (0.000 s). Both sat under the ceiling. So
#     this arm has been offered seventeen refusals on boxes that were serving
#     and none on the two measured minutes that were not — and the only one of
#     those two carrying a queue is the LOAD arm's, at 104.58 against a ceiling
#     of 25, which is why daemon_probe() asks all three and names whichever
#     fired.
#     Do not over-read the inversion either. The arm is prophylactic: it refuses
#     before a build, so "the API was answering" is not by itself proof the refusal
#     was wrong — a strained array behind a healthy daemon is exactly the state a
#     build would break. What these bursts prove is narrower and still decisive:
#     one number read once cannot separate a queue that is already draining from
#     one that is still building, and on this instrument the clinic median is 1
#     against a ceiling of 200. So the defect is the single sample, not the level.
#     Three instruments bound how wide one sample is, all three read with the
#     gate's own awk expression, and on all three the next sample is back in the
#     ordinary single digits. Each pair is the burst row and the row after it:
#       8 s, 23 Nov 09:05:10 IST (tmp/band-2311.log): 151, with load1 3.17,
#         D-state 3 and `/erp/` 200 in 0.360 ms; the next sample reads 2.
#       10 s (tmp/field12-dense.csv, whose sampler has since run to completion:
#         540 samples, last one 14:50:24 IST on 23 Nov, so this file is finished
#         and safe to count). Ten of its rows sit over the ceiling, and they
#         split into six isolated samples and two runs of two. The six, each
#         with the row after it: 248 at 13:35:17 IST reading 1 at 13:35:27, 205
#         at 14:00:10 (D-state 4) reading 1 at 14:00:20, 351 at 14:27:14
#         reading 1 at 14:27:24, 218 at 14:33:48 reading 1 at 14:33:59, 237 at
#         14:41:49 reading 2 at 14:42:00, and 354 at 14:46:11 reading 3 at
#         14:46:22. The two runs of two: 693 at 14:39:55 IST still reading 238
#         at 14:40:06, and 401 at 14:45:08 reading 1,616 at 14:45:19 — eight
#         times the ceiling, eleven seconds after a sample already over it.
#         Both runs then end on the next sample, so nothing in the file is
#         wider than two: the 238 at 14:40:06 reads 1 at 14:40:16 and the 1,616
#         at 14:45:19 reads 2 at 14:45:29. The sub-ceiling bursts read like the
#         six: 112 at 13:24:35 —
#         load1 3.84, D-state 1, `docker ps` 30 ms, `/api/healthz` 200 in 10 ms
#         — reading 1 at 13:24:46, and 137 at 13:30:26 reading 1 at 13:30:36.
#       53 s (tmp/field12-band.csv, still being written, so these are named by
#         their own stamps and not counted): 299 at 11:32:14 IST (load1 5.52,
#         D-state 1) reading 1 at 11:33:07, 386 at 11:42:50 (load1 6.61, D-state
#         3) reading 1 at 11:43:43, 217 at 14:07:04 (load1 6.62, D-state 3,
#         `/api/healthz` 200 in 20 ms) reading 1 at 14:07:57, and 259 at
#         15:00:21 (load1 4.16, D-state 0) reading 0 at 15:01:15.
#     Every one of them was served while it lasted: all ten dense rows and all
#     four band rows answered `/api/healthz` 200. So the window is not chosen by
#     asking how long pressure can last — the storm series answers that, 21
#     over-ceiling `md2aquSz` samples in 14 runs, the deepest four consecutive
#     300 s samples, about 1,200 s, with load1 runs reaching 19 samples
#     (tmp/storm-20261122-0203.csv). It is chosen by asking how short the wait
#     can be and still tell the two shapes apart, and the finished series
#     answers in one line: at ONE sample interval eight of the ten dense rows
#     clear and two do not; at TWO intervals ten of ten clear. Nothing in this
#     box's own queue record survives a wait as long as two of them, and that
#     arithmetic is what decides the number: slept for the ~21 s between
#     14:45:08 IST and the sample two after it, the arm reads the 2 that
#     follows 1,616 and calls the widest pressure this file holds a drain. So
#     DAEMON_MD_INFLIGHT_CONFIRM_SECONDS is one sample interval — 10 s, of the
#     finest instrument that ran long enough to count — and not a window chosen
#     in the middle between the burst widths and the storm run, because on this
#     instrument a burst and a sustained event are one sample apart from each
#     other, so the middle of that gap was never a safe place to put a gate.
#     10 of those 14 storm
#     runs are one sample long, which is the same shape as the six, and it is
#     written here rather than smoothed over: a queue that appears and drains
#     inside one sample interval is indistinguishable at ANY interval, so this
#     arm claims only the pressure a second sample can still see.
#     Both directions cost something, and both are measured. Start with what
#     the fourteen rows above have in common: on every one of them the QUEUE leg
#     is the sole arm that would have fired — load1 3.78-8.51 against 25,
#     D-state 0-5 against 20, `docker ps` 20-229 ms against 5,000 ms — and the
#     ERP answered 200 on all fourteen, in 10-39 ms. Twelve of the fourteen are
#     back under the ceiling at their own file's next sample, and those twelve
#     are the wrong refusals this change removes. The two instruments do not
#     bound that twelve equally, and the difference is said rather than
#     smoothed over: for the eight dense rows the next sample IS the
#     confirmation interval, ten or eleven seconds later, so their clearance is
#     measured at exactly the wait the arm sleeps; for the four band rows it
#     comes 53 s later, which proves the burst drained without proving it had
#     drained by ten seconds. The two that do NOT clear are minutes the ERP was
#     also serving, and the arm stops them: a deploy begun at 14:45:08 IST
#     sleeps ten seconds, finds 1,616 I/Os queued instead of 401, and refuses a
#     box whose `/api/healthz` was answering in 39 ms. That is what this arm
#     costs on a box that was serving, and it is stated rather than argued
#     away. The defence is that the arm exists for the 22 Nov stall, not for
#     the current request latency, and the corpus cannot close that question,
#     because no field-12 sampler ran during the stall —
#     tmp/storm-20261122-0203.csv has no field-12 column at all, so its
#     silence is a missing instrument, not an answer. What the census DOES
#     settle is the narrower question of whether asking for a second sample can
#     hide a refusal. Cut at the same 15:15 IST instant, of the 908 rows only
#     two did not get a 200, 30 Oct
#     21:01:10 IST (queue 187, load1 104.58) and 30 Oct 21:30:23 IST (queue 0,
#     no answer at all) — both already under this arm's ceiling, so the queue
#     leg has never been the sole reason for refusing a minute the ERP did NOT
#     answer, and confirming it cannot un-make a refusal it never made. The
#     21:01 minute was the load arm's, at 104.58 against 25, and that arm is not
#     confirmed: /proc/loadavg is a one-minute decay, so it is already a duration
#     statistic. Neither is procs_blocked, which has no measured false positive
#     to trade away — its worst recorded value here is 8 against a ceiling of 20.
#   1-minute load average — `/proc/loadavg` field 1, over 1,034 five-minute
#   samples, 18-22 Nov (tmp/storm-20261122-0203.csv). Percentiles in this block
#   are nearest-rank (rank = ceil(p/100 x 1,034)) everywhere: median 3.46, 95th
#   14.84, 99th 635.87, max 979.35 at 2026-11-22 01:33:09 IST. The median is the
#   one method-sensitive figure here, and it was quoted wrong because of it:
#   the two middle samples are 3.46 and 3.47, so their mean is 3.465 — a tie that
#   prints 3.46 under JS toFixed(2) and 3.47 under round-half-up, meaning even the
#   average of the two disagrees with itself by rounding rule. Nearest-rank gives
#   one answer, 3.46, and is the rule this block uses; an earlier draft put 3.47
#   next to by-rank percentiles, which is two rules in one sentence.
#   Clinic hours, 23 Nov: load1 2.92-4.01 across the 15-sample band above
#   (tmp/band-2311.log), and 3.87-4.85 across a second 15 samples at
#   09:58:49-10:00:45 IST where the queue reached 1-9 and `/erp/` answered 200 in
#   0.274-0.391 ms (tmp/queueband-2311.csv, the gate's own awk again). The 5.61
#   an earlier draft quoted at 09:17:52 IST is in neither file, and neither
#   contains a 09:17 sample at all: that number was typed rather than measured,
#   and it is retired here instead of left behind to be believed.
#   A high load on its own is not the stall, and the same file proves it: of the
#   37 samples above the load ceiling, nine had `docker ps` answering in 19-69 ms
#   — at 22 Nov 01:00 and 01:05 IST load1 was 83.08 and 87.64 while md2's
#   interval-average queue sat at 48.93 and 76.86, both under that series' own
#   95th percentile of 87.04. So the refusal names the reading that fired and
#   never asserts a cause it did not measure.
#   35 of the 37 fall between 00:00 and 02:59 IST. Two do not, and an earlier
#   draft of this comment described all 37 as "the 21 and 22 Nov overnight
#   storms", which is how a ceiling acquires a defence it has not earned:
#     21 Nov 22:11:56, load1 43.22, IS a storm minute — `docker ps` took
#       87,119 ms, the same probe read containersUp 0, and the recovery guard's
#       own rc was 9.
#     21 Nov 12:00:35, load1 156.80, is NOT, and it is noon: 31 containers up,
#       `docker ps` answering in 2,570 ms — inside this gate's own 5,000 ms
#       latency ceiling — with md2's interval-average queue at 36.83, under its
#       series' 95th percentile. It was a swap storm rather than a calm minute
#       (iowait 66.2%, 6,849 MB in swap), but it is the only one of the six
#       samples in 1,034 in which the load arm fires while the latency arm is
#       inside its ceiling and md2's own queue sits under its 95th percentile,
#       that falls in a clinic hour — the other five are all between 00:00 and
#       02:59. If the 25 ever stops a healthy midday build, this is the minute to
#       re-read, and the fix there is to ask the array and the daemon as well as
#       the load — not to raise a number until it stops meaning anything.
#   threads in D-state — `/proc/stat` line 11, `procs_blocked`: 0-3 across the
#   clinic-hours samples above, 0-6 (max 6) across the 52 post-wedge night
#   samples 22 Nov 02:03-06:35 IST (tmp/nas-samples-2211b.csv, whose own
#   `procsBlocked` column is this same file). An earlier draft of this comment
#   quoted "67-81" here: that column was `blockedRecs`, a cumulative
#   `dmesg | grep -c 'blocked for more than'` count (tmp/probe-current.sh:103),
#   the same column reads 69-74 across those 52 night samples, and 67-81 is in
#   neither number — so the draft was wrong twice over, in the reading and in
#   the range. A cumulative count only ever grows and says nothing about the
#   instant you deploy in, which is why it is not a gate.
#
# The margins, stated rather than claimed. 25 is above 997 of the 1,034 load
# samples and sits in a real gap — the nearest ordinary values underneath it are
# 20.01 and 20.97 — and 35 of the 37 above it are storms in the three hours
# after midnight, with the two exceptions named above rather than folded into
# that sentence. 20 for D-state is 2.5x the worst value this counter has been
# seen to hold here. 200 for the queue is the tightest of the
# three, and the re-measure this block used to ask of it has been done: the
# clinic peak it has to be defended against is not the 151 of one 112-second
# band but 1,616, and fourteen clinic-hour samples sit over the ceiling — ten
# of them in the ten-second file, four in the 53-second one, between 11:32 and
# 15:00 IST on the same Monday — on a box whose `/api/healthz` answered every
# one of them in 39 ms or less. That is the sample being wrong rather than the
# level, and it is behaviour now: this arm re-reads field 12 after
# DAEMON_MD_INFLIGHT_CONFIRM_SECONDS and refuses only if the second reading
# agrees, so the eight dense bursts measured at exactly this wait, and the four
# band ones that drain within one 53 s sample, are a printed near-miss and a
# build that goes ahead, while the two that keep climbing are stopped. Two of
# the three arms still decide on one instant, and that is deliberate rather
# than unfinished — /proc/loadavg is a one-minute decay, and procs_blocked has
# no clinic-hours sample near its ceiling in any band in this block, while
# field 12 has fourteen over its ceiling between 11:32 and 15:00 IST. The cost
# of a wrong refusal is a re-run five minutes later, against the cost of the
# opposite mistake, which was the 22 Nov outage.
#
# There is a better-separated form of the queue signal: the interval AVERAGE
# (iostat's aqu_sz, = ms_doing_io delta over elapsed). Over the same 1,034
# samples, same nearest-rank rule, it is median 6.14, 95th 87.04, 99th 298.18,
# max 2,320.19 — and it crosses 200 in 21 of them, so it is NOT automatically
# safer than the instantaneous reading and its ceiling has to be chosen from
# that distribution rather than copied from the 200 above. Five of those 21
# crossings are inside clinic hours, and one of them IS the series maximum:
# 21 Nov 11:50:06 IST, aqu_sz 2,320.19 with md2 writing 244,220 KB/s, while
# load1 was 7.89 and `docker ps` answered in 30 ms. So a two-sample arm on this
# statistic would have refused a Saturday morning the box spent serving. Whether
# the instantaneous arm would have blinked there is not measured, and that is the
# distinction to keep hold of: nothing read field 12 on 21 Nov, so its silence is
# a missing instrument rather than an answer, and it is the 23 Nov band above that
# has since shown what one instantaneous reading does at a clinic hour. The
# average form needs two samples, so it is the next iteration and not this one.
#
# `md2` %util is not one of these signals, and the reason is a separation test
# rather than a colour: over those 1,034 samples it is median 98.4, 95th 100.0, max
# 100.2 and min 0.0. An earlier draft of this comment called it permanently red
# "including every calm minute", which the column does not do — of the 1,009 calm
# samples 387 read under 90, 193 read under 50 and 12 read exactly 0.0, so the
# calm minutes span the whole range. That spread is the disqualification: storms
# median 100.0 against calm 98.3, a 1.7-point gap on a column whose calm side runs
# from 0.0 to 100.2. A gate that separates a stall from an ordinary minute by 1.7
# points is one the operator learns to override, and here overriding it would be
# correct, which is the actual reason it is not one of the three arms.
DAEMON_MD_INFLIGHT_MAX="${DEPLOY_MD_INFLIGHT_MAX:-200}"
DAEMON_LOAD1_MAX="${DEPLOY_LOAD1_MAX:-25}"
DAEMON_PROCS_BLOCKED_MAX="${DEPLOY_PROCS_BLOCKED_MAX:-20}"
# How long the queue arm waits before it believes itself. Field 12 has no
# memory, so a burst that is already draining looks exactly like pressure that
# is still building, and the number is settled by the finished 10 s series in
# the block above rather than by an interval-averaging argument: of the
# fourteen over-ceiling rows it names, twelve are back in single digits one
# sample later and the only two that are not — 693 then 238, 401 then 1,616 —
# are still over the ceiling at ONE interval and gone at TWO. One sample
# interval is therefore the whole discriminative range this box has produced,
# and a window as long as two of them, the 21 s from either run's first sample
# to the one after its second, reads sustained pressure as a plain drain. The
# shipped draft of this block guessed the same figure without any series
# behind it ("a second reading ~10 s later", in cb44e7441, the deploy.sh this
# branch replaces), so the agreement is luck rather than corroboration; what
# changed is
# that the number is now read off tmp/field12-dense.csv's own step. It is
# slept ONLY when the queue leg is the sole reason a deploy would stop: if the
# load or D-state leg
# or the daemon's own answer is already refusing, the outcome cannot change and
# the gate adds no time to a run it is going to stop anyway. Rehearsal takes
# the same reading, because a rehearsal that says "a real run would STOP" when
# the real run would confirm-and-clear is a rehearsal that lies.
DAEMON_MD_INFLIGHT_CONFIRM_SECONDS="${DEPLOY_MD_INFLIGHT_CONFIRM_SECONDS:-10}"
# The seam is the DIRECTORY, on purpose, and not the three file names: which
# file each reading comes out of is exactly the kind of thing that is silently
# wrong in production and green in a test. Measured on the clinic NAS, 2026-11-23
# 08:43-08:49 IST: `/proc/stat` line 11 is `procs_blocked 1`, and `/proc/vmstat`
# (95 lines) has no `procs_blocked` anywhere in it — so a D-state arm written
# against vmstat reads nothing, expands to empty, and stays permanently inert on
# the one box it was built for. scripts/deployScript.test.mjs is therefore handed
# a directory holding BOTH real bodies, so pointing at the wrong file is a caught
# bug rather than a passing test.
PROC_DIR="${DEPLOY_PROC_DIR:-/proc}"

BOLD=$'\033[1m'; RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; NC=$'\033[0m'
info() { printf '%s▶%s %s\n' "$BOLD" "$NC" "$*"; }
ok()   { printf '%s✓%s %s\n' "$GREEN" "$NC" "$*"; }
warn() { printf '%s!%s %s\n' "$YELLOW" "$NC" "$*"; }

# The one exit path for every stop. Nobody should have to read a stack trace to
# know what happened: say what stopped, and what to do next.
#
# Once the containers have been recreated, every stop also prints the way back.
# Before the cutover there is nothing to roll back — the clinic is still running
# the images it was, and saying so is more useful than offering a rollback.
AFTER_CUTOVER=0
ROLLBACK_TAG=""
rollback_hint() {
  [ -n "$ROLLBACK_TAG" ] || return 0
  printf '  To go back to the previous images:\n'
  printf '    docker tag %s-api:%s %s-api:latest\n' "$PROJECT_NAME" "$ROLLBACK_TAG" "$PROJECT_NAME"
  printf '    docker tag %s-web:%s %s-web:latest\n' "$PROJECT_NAME" "$ROLLBACK_TAG" "$PROJECT_NAME"
  printf '    docker compose -p %s up -d --no-deps api web\n' "$PROJECT_NAME"
}
die() {
  printf '\n%s%s✗ DEPLOYMENT STOPPED%s\n' "$BOLD" "$RED" "$NC"
  printf '  %s\n' "$1"
  shift
  for line in "$@"; do printf '     %s\n' "$line"; done
  if [ "$AFTER_CUTOVER" = 1 ]; then echo ""; rollback_hint; fi
  printf '\n  Full log: %s\n\n' "$LOG"
  exit 1
}

# ── Arguments ────────────────────────────────────────────────────────────────
# Keep the raw argv: the loop below shifts every flag away, so `"$@"` is empty for
# the rest of the script — and step 3 hands the run to a fresh bash when the
# fast-forward replaced this file, which would then start with no arguments at all.
ORIG_ARGS=("$@")
REHEARSE=0
TARGET_REF="origin/main"
TARGET_GIVEN=0
APPROVE_DESTRUCTIVE=""
# What the containers, not Git, report as running. Step 2 fills it in; anything
# that has to say "the clinic is still on X" before step 2 runs says this instead
# of guessing from the checkout (`set -u` makes an unset reference fatal, so it is
# given a value that is true wherever it is read).
RUNNING_DESC="unknown (this run had not reached the question yet)"
while [ $# -gt 0 ]; do
  case "$1" in
    --check|--dry-run|--rehearse) REHEARSE=1 ;;
    --approve-destructive) shift; APPROVE_DESTRUCTIVE="${1:-}" ;;
    # Accepted so the automation can pass it; it skips no gate, because every
    # gate here either passes or stops the deploy — none of them asks a question.
    --yes|-y) ;;
    -h|--help) sed -n '2,45p' "$0"; exit 0 ;;
    *)
      if [ "$TARGET_GIVEN" = 0 ]; then
        TARGET_REF="$1"; TARGET_GIVEN=1
      else
        die "Unknown argument '$1'." \
          "Usage: deploy.sh [--check] [commit-or-branch] | --approve-destructive \"reason\""
      fi
      ;;
  esac
  shift
done

# ── Log: every run leaves a file an operator can be asked for on the phone ───
mkdir -p "$LOG_DIR" 2>/dev/null || { LOG_DIR="${TMPDIR:-/tmp}/care-deploy-logs"; mkdir -p "$LOG_DIR"; }
LOG="${LOG_DIR}/deploy-${RUN_ID}.log"
CHECK_OUT="${LOG_DIR}/migrations-check-${RUN_ID}.txt"

# ── What this process actually loaded ────────────────────────────────────────
# bash reads a script as it runs it, out of the file it was handed. Step 3 moves
# that file: `git merge --ff-only` rewrites deploy.sh in the checkout while this
# process is still executing the text of the commit being left behind.
#
# This is not hypothetical — it is the last production deploy, measured from its
# own log (/volume1/docker/care-deploy-logs/deploy-20261113T024507Z.log). That run
# fast-forwarded 64dec701 → 85b34998, and 85b34998 is PR #1347, the commit that
# replaced the one-shot healthz curl with a poll to a deadline. The run built and
# recreated the images carrying that fix, saw both containers healthy at 20 s and
# nginx answering on 8888, and then stopped the deploy on ONE curl that returned
# 503 — quoting "http://127.0.0.1:8888/api/healthz is not OK — the API or its
# database is unhealthy even though the containers report healthy". That sentence
# does not exist in 85b34998; it is the gate the run had just deleted, still
# answering from the text loaded before the fast-forward. New code in the images,
# old gate in the process. The deployment it refused had, in fact, succeeded:
# measured 2026-11-13 04:53:58Z, /api/healthz is 200 and /api/health reports
# commit 85b34998b43f.
#
# So the script records its own bytes here, before anything can move the
# checkout, and will not keep going as itself if those bytes are no longer what
# is on disk.
#
# Resolved before `cd "$DEPLOY_DIR"` (step 1, line 342), because on the NAS this
# is launched as ./deploy.sh from the parent directory through a symlink; after
# that cd the same relative word would name a different file. `cksum` is on the
# NAS at /usr/bin/cksum (measured 2026-11-13); if it were ever missing the
# fingerprint is a constant, the comparison below can never fire, and the deploy
# behaves exactly as it did before this existed — a missing check, never a stop.
SELF_SRC="$(cd "$(dirname "$0")" 2>/dev/null && printf '%s/%s' "$PWD" "$(basename "$0")")"
[ -n "$SELF_SRC" ] || SELF_SRC="$0"
self_fingerprint() { cksum "$SELF_SRC" 2>/dev/null || printf 'unreadable'; }
SELF_LOADED="$(self_fingerprint)"

# ── Helpers ──────────────────────────────────────────────────────────────────
dc() { docker compose -p "$PROJECT_NAME" "$@"; }

# The published ERP port lives in .env. Read that one line, never the file — and
# note this is why the probes below work: docker compose interpolates
# ${HOST_PORT} itself, the old script probed a hard-coded :8080 that care-api has
# not published for months, so its health check could only ever time out.
host_port() {
  local p=""
  if [ -f .env ]; then
    p="$(sed -n 's/^HOST_PORT=//p' .env | tail -1 | tr -d '[:space:]')"
  fi
  printf '%s' "${p:-8888}"
}

# /proc/uptime is a float read with no subprocess, so taking two of them cannot
# itself block on the wedged engine being measured — the same reason the storm
# monitor uses it. Empty where /proc is absent, and the caller falls back to
# whole seconds.
uptime_seconds() { cut -d ' ' -f1 /proc/uptime 2>/dev/null || true; }

# Field 12 of the busiest md* device, which is "I/Os currently in progress" at
# the instant the file is read. It is a function because the queue arm reads it
# twice and the two readings have to be the same instrument: the bands quoted
# above were captured on the NAS with this expression, and a second read that
# disagreed about which device counts as busiest would be a different statistic
# wearing the same name.
md_inflight_peak() {
  awk '$3 ~ /^md[0-9]+$/ { if (seen == 0 || $12 + 0 > m + 0) { m = $12; seen = 1 } }
       END { if (seen) printf "%d", m }' "$PROC_DIR/diskstats" 2>/dev/null || true
}

# Ask the engine one cheap question and time the answer. `mode=rehearse` reports
# what a real run would do and stops nothing; otherwise a slow or silent engine
# stops the deploy before the build, which is the heaviest I/O this box sees.
daemon_probe() {
  local mode="$1" a="" b="" ms="" rc=0 mem="" reason="" wall
  local inflight="" load1="" blocked="" readings="" queued="" inflight2=""
  mem="$(awk '/^MemAvailable:/ { print int($2 / 1024) }' "$MEMINFO_PATH" 2>/dev/null || true)"
  a="$(uptime_seconds)"
  wall="$(date +%s)"
  if command -v timeout >/dev/null 2>&1; then
    timeout "${DAEMON_PROBE_SECONDS}" docker ps -q >/dev/null 2>&1 || rc=$?
  else
    warn "timeout(1) is not on this box: the daemon probe will run unbounded."
    docker ps -q >/dev/null 2>&1 || rc=$?
  fi
  b="$(uptime_seconds)"
  if [ -n "$a" ] && [ -n "$b" ]; then
    ms="$(awk -v x="$a" -v y="$b" 'BEGIN { printf "%d", (y - x) * 1000 }')"
  else
    ms="$(( $(date +%s) - wall ))000"
  fi

  if [ "$rc" = 124 ]; then
    reason="did not answer within ${DAEMON_PROBE_SECONDS}s (timeout ended the call)"
  elif [ "$rc" != 0 ]; then
    reason="refused the question (docker ps exited ${rc})"
  elif [ -n "$ms" ] && [ "$ms" -gt "$DAEMON_MAX_MS" ]; then
    reason="answered only after ${ms} ms, over the ${DAEMON_MAX_MS} ms a build needs"
  fi

  # The array arms. Field 12 of /proc/diskstats is "I/Os currently in progress"
  # ($9 of the /sys/block file) and the busiest md* device is the one the build
  # would be writing into. The load and D-state legs are one read each: one is a
  # one-minute decay by construction, the other has no clinic-hours sample near
  # its ceiling in this block's bands. The queue leg is read twice when it fires,
  # because that counter has no memory at all and the burst-vs-pressure
  # distinction is the whole reason it has — see DAEMON_MD_INFLIGHT_CONFIRM_SECONDS.
  inflight="$(md_inflight_peak)"
  load1="$(awk 'NR == 1 { print $1 }' "$PROC_DIR/loadavg" 2>/dev/null || true)"
  blocked="$(awk '/^procs_blocked[[:space:]]/ { print $2 }' "$PROC_DIR/stat" 2>/dev/null || true)"

  if [ -n "$load1" ] && awk -v a="$load1" -v b="$DAEMON_LOAD1_MAX" 'BEGIN { exit !(a + 0 > b + 0) }'; then
    reason="${reason:+$reason; }load average is ${load1}, over the ${DAEMON_LOAD1_MAX} a build may be added to"
  fi
  if [ -n "$blocked" ] && awk -v a="$blocked" -v b="$DAEMON_PROCS_BLOCKED_MAX" 'BEGIN { exit !(a + 0 > b + 0) }'; then
    reason="${reason:+$reason; }${blocked} processes are stuck in D-state waiting for it, over the ${DAEMON_PROCS_BLOCKED_MAX} that means the array is the bottleneck"
  fi

  if [ -n "$inflight" ] && awk -v a="$inflight" -v b="$DAEMON_MD_INFLIGHT_MAX" 'BEGIN { exit !(a + 0 > b + 0) }'; then
    queued="array has ${inflight} I/Os queued, over the ${DAEMON_MD_INFLIGHT_MAX} a build may be added to"
    if [ -n "$reason" ]; then
      # Something else already refuses, so a second sample cannot change the
      # decision and this gate does not spend the confirmation wait on a run it
      # is stopping anyway. The queue number is still reported, unconfirmed.
      reason="${reason}; ${queued}"
    else
      sleep "${DAEMON_MD_INFLIGHT_CONFIRM_SECONDS}"
      inflight2="$(md_inflight_peak)"
      if [ -z "$inflight2" ] || awk -v a="$inflight2" -v b="$DAEMON_MD_INFLIGHT_MAX" 'BEGIN { exit !(a + 0 > b + 0) }'; then
        # Unreadable fails closed: the absence of a second sample is not
        # evidence that the array drained.
        reason="${queued}${inflight2:+, and still ${inflight2} after ${DAEMON_MD_INFLIGHT_CONFIRM_SECONDS}s}"
      else
        warn "The array queued ${inflight} I/Os and then ${inflight2} ${DAEMON_MD_INFLIGHT_CONFIRM_SECONDS}s later: that first reading was a burst already draining, not pressure. Building."
      fi
    fi
  fi

  readings="queue ${inflight:-unreadable}${inflight2:+ then ${inflight2}}, load1 ${load1:-unreadable}, D-state ${blocked:-unreadable}"

  if [ -n "$mem" ] && [ "$mem" -lt "$DAEMON_MEM_WARN_MB" ]; then
    warn "MemAvailable is ${mem} MB (under ${DAEMON_MEM_WARN_MB} MB). That alone does not stop a deploy: measured 21 Nov, at this level the daemon answered 'docker ps' within 400 ms in 40 of 63 samples and within 5,000 ms in 54 of them. It is printed because a build starting now writes thousands of layers into an array that is already queueing."
  fi

  if [ -z "$reason" ]; then
    ok "Docker engine answered 'docker ps' in ${ms} ms${mem:+, MemAvailable ${mem} MB}; array: ${readings}"
    return 0
  fi
  if [ "${DEPLOY_SKIP_DAEMON_GATE:-0}" = 1 ]; then
    warn "DEPLOY_SKIP_DAEMON_GATE=1: continuing although the engine ${reason}."
    return 0
  fi
  if [ "$mode" = rehearse ]; then
    warn "A real run would STOP right here: the Docker engine ${reason}."
    return 0
  fi
  die "The Docker engine ${reason}, so nothing is being built." \
    "No image was rebuilt, no container was restarted, no migration was touched: the clinic keeps running exactly what it runs now." \
    "Do not start a build into that. On 2026-11-18 an image build began on an engine already this slow, dockerd stopped serving, and every container on the NAS went down with it — that cost the clinic far more than waiting costs." \
    "Re-check, read-only:  docker ps        (and the instrument the Docker Daemon light uses:  sh docker-daemon-probe.sh)" \
    "The cause is rarely Docker. On 22-23 Nov the queue and the D-state count were owned by DSM's own background work — Synology media indexing, cloud-vmtouchd and the Duplicati backup — and a build added to that is what wedged the daemon. Find it with:  ps -eo pid,etimes,rss,comm --sort=-rss | head -20" \
    "When it answers in milliseconds and the queue is empty again, run this script again — it starts from the top." \
    "Only if you have decided the engine is fine:  DEPLOY_SKIP_DAEMON_GATE=1 $0"
}

# The n-th host address of a CIDR block, as a dotted quad.
cidr_host() {
  awk -v cidr="$1" -v off="${2:-10}" 'BEGIN {
    split(cidr, parts, "/"); prefix = parts[2] + 0;
    split(parts[1], oct, ".");
    value = ((oct[1] * 256 + oct[2]) * 256 + oct[3]) * 256 + oct[4];
    size = 2 ^ (32 - prefix);
    base = value - (value % size);
    addr = base + off;
    printf "%d.%d.%d.%d\n", int(addr / 16777216) % 256, int(addr / 65536) % 256, int(addr / 256) % 256, addr % 256;
  }'
}

# The range a CIDR block covers, however the block was named: a network Docker
# allocated itself is described by its containers' addresses, which name a host
# inside the range rather than the range itself.
cidr_range() {
  awk -v cidr="$1" 'BEGIN {
    split(cidr, parts, "/"); prefix = parts[2] + 0;
    split(parts[1], oct, ".");
    value = ((oct[1] * 256 + oct[2]) * 256 + oct[3]) * 256 + oct[4];
    size = 2 ^ (32 - prefix);
    base = value - (value % size);
    printf "%d.%d.%d.%d/%d\n", int(base / 16777216) % 256, int(base / 65536) % 256, int(base / 256) % 256, base % 256, prefix;
  }'
}

# ── Static addressing pre-flight ────────────────────────────────────────────
# docker-compose.override.yml pins each service's address so that no request
# the ERP makes has to be answered by Docker's embedded DNS. A pinned address
# can only be handed out by a network that was CREATED WITH a user-defined
# subnet. A network Docker allocated itself refuses it:
#
#   Error response from daemon: user specified IP address is supported only
#   when connecting to networks with user configured subnets
#
# That refusal does not fail the deploy — it fails the RECREATE. Compose stops
# and removes the running container before it creates the new one, so the api
# and the web are gone and never come back, and the clinic is left with no ERP
# at all. Measured on the NAS 2026-11-22: a scratch network Docker had
# allocated itself refused a pinned address and took both of its containers down
# with it, while the ERP's own network took the same address without a word.
#
# So this gate asks the engine the only question that matters, BEFORE anything
# is stopped: will it take the address?
#
# It fails closed on that one refusal and on nothing else. Any other reason the
# probe cannot run — no image, an address already taken, no daemon — is a
# warning, because a gate that stops deploys it cannot justify is worse than
# the fault it guards.
static_addressing_preflight() {
  local net="${PROJECT_NAME}_default"
  local image="${PROJECT_NAME}-api:latest"
  local cfg="" range="" subnet="" ip="" out="" rc=0 off=0 refusal="" pinned=0 f=""

  # Is anything pinned at all? The compose files say so plainly, and the merged
  # config says so too. Both are asked: the files are the ones that ship, and
  # the merged config is the authoritative view of what compose will build.
  # Neither mentioning a pinned address means there is nothing to guard, and the
  # names resolve through Docker's DNS as they always did.
  for f in "$DEPLOY_DIR/docker-compose.yml" "$DEPLOY_DIR/docker-compose.override.yml"; do
    [ -f "$f" ] || continue
    if grep -q 'ipv4_address' "$f"; then pinned=1; fi
  done
  if [ "$pinned" = 0 ]; then
    cfg="$(dc config --format json 2>/dev/null || true)"
    case "$cfg" in
      *ipv4_address*) pinned=1 ;;
    esac
  fi
  [ "$pinned" = 1 ] || return 0

  # Which range to probe in. A network Docker allocated itself has an EMPTY
  # IPAM config — the range it hands out is declared nowhere — so reading the
  # subnet from IPAM.Config alone would leave this gate unable to probe the one
  # case it exists for, and it would fail open on exactly the fault it guards.
  # The containers attached to such a network carry the range in their own
  # addresses, so that is what is asked for instead.
  range="$(docker network inspect "$net" --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null || true)"
  if [ -z "$range" ]; then
    range="$(docker network inspect "$net" --format '{{range .Containers}}{{.IPv4Address}} {{end}}' 2>/dev/null | tr ' ' '\n' | grep -m1 '/' || true)"
  fi
  if [ -z "$range" ]; then
    warn "Could not read the address range of ${net}; the static-addressing check did not run."
    return 0
  fi
  subnet="$(cidr_range "$range")"

  if ! docker image inspect "$image" >/dev/null 2>&1; then
    warn "No local ${image} to probe with; the static-addressing check did not run."
    return 0
  fi

  # base+10 onwards: clear of the gateway at .1 and of the .2-.5 the ERP pins.
  for off in 10 11 12; do
    ip="$(cidr_host "$range" "$off")"
    rc=0
    out="$(docker run --rm --network "$net" --ip "$ip" --entrypoint /bin/true "$image" 2>&1)" || rc=$?
    if [ "$rc" = 0 ]; then
      ok "The engine will hand out a pinned address on ${net} (${subnet}) — probed ${ip}"
      return 0
    fi
    case "$out" in
      *"user specified IP address"*) refusal="$out"; break ;;
    esac
  done

  if [ -n "$refusal" ]; then
    if [ "$REHEARSE" = 1 ]; then
      warn "A real run would STOP right here: the Docker engine will not hand out the pinned address this deploy asks for." \
        "The compose network ${net} (${subnet}) was allocated by Docker itself, and Docker refuses a pinned address on a network it allocated itself:" \
        "  ${refusal}" \
        "Compose stops and removes the running ${API_CONTAINER} and ${WEB_CONTAINER} BEFORE it creates the new ones, so this would leave the clinic with no ERP at all — not a failed deploy, a missing one." \
        "Recreate that network with an explicit subnet — docker-compose.override.yml declares the one to use — and the deploy will go through."
      return 0
    fi
    die "The Docker engine will not hand out the pinned address this deploy asks for." \
      "The compose network ${net} (${subnet}) was allocated by Docker itself, and Docker refuses a pinned address on a network it allocated itself:" \
      "  ${refusal}" \
      "Compose stops and removes the running ${API_CONTAINER} and ${WEB_CONTAINER} BEFORE it creates the new ones, so this would leave the clinic with no ERP at all — not a failed deploy, a missing one." \
      "Nothing has been deployed: the clinic still runs ${RUNNING_DESC}." \
      "Recreate that network with an explicit subnet — docker-compose.override.yml declares the one to use — and run this script again. Removing a network needs the containers on it stopped first, so plan that for a quiet minute." \
      "Or take the pinned addresses out of docker-compose.override.yml and let the service names resolve through Docker's DNS again."
  fi

  warn "Could not confirm that the engine will hand out a pinned address on ${net} (${subnet})."
  warn "Last answer: ${out:-none}"
  return 0
}

# ── Pinned-address drift ────────────────────────────────────────────────────
# The gate above asks whether the engine is WILLING to hand out a pinned address.
# This one asks whether the address that was handed out is still the one its peer
# is dialling. Those are different failures, and only one of them is silent.
#
# Measured on the clinic's box in the small hours of 2026-11-26. care-db and
# care-redis had come back from an outage through a path that bypassed
# `docker compose`, so the pins declared in docker-compose.override.yml never
# reached them (their .NetworkSettings.Networks.IPAMConfig read `null`) and the
# allocator handed them the reverse of what the override declares: the database
# sitting on the cache's address and the cache on the database's. care-api had
# been created WITH the override, so its /etc/hosts still named the pins — which
# left it dialling Redis on 5432 and Postgres on 6379.
#
# What that state looks like on every instrument the clinic already watches:
# `docker ps` reports all four containers Up (healthy), /erp/ answers 200 because
# it is a static nginx page, and only /api/healthz says 503 {"db":"unreachable"}.
# So the first thing a deploy notices was the migration pre-flight failing with
# "PostgreSQL did not become ready after 60s" — naming a container that had been
# healthy and ready for 40 minutes, through a probe loop that hides why — and the
# advice printed under it ("the usual cause is care-db not being healthy yet")
# pointed at nothing. Naming the real cause took three inspect commands at
# 03:00 IST. This gate reads the same two facts and prints them side by side.
#
# It fails closed on the one thing that can be certain: a name in a container's
# /etc/hosts whose address the peer does not hold. A hosts file that cannot be
# read, an entry that is not there (a box with no override has nothing pinned and
# therefore nothing to drift), a container that does not exist, or an engine that
# will not answer is a warning and the deploy continues, because "cannot see" is
# not "unsafe to deploy".
#
# And unlike the schema gates a refusal here costs nothing to obey, because no
# number of deploys fixes it: this script recreates only api and web, so a drifted
# db/redis pair stays drifted until someone recreates those two. Finding that out
# before the cutover is the whole point — finding it after costs the clinic its
# ERP plus a rollback.
pinned_address_drift() {
  local drifted="" outside="" name peer hoster hosts="" last_hoster="" want="" have="" ipam

  # name / the container that must hold it / the container that dials it. The
  # dialler's own hosts file is the expectation rather than this script's opinion:
  # compose wrote it from `extra_hosts` when that container was created, which is
  # exactly the half of the promise that a recreate-bypassing recovery cannot move.
  while read -r name peer hoster; do
    [ -n "$name" ] || continue
    if [ "$hoster" != "$last_hoster" ]; then
      hosts="$(docker exec "$hoster" cat /etc/hosts 2>/dev/null || true)"
      last_hoster="$hoster"
    fi
    if [ -z "$hosts" ]; then
      warn "Could not read ${hoster}'s /etc/hosts, so the pin check could not ask what it dials \"${name}\"."
      continue
    fi
    want="$(printf '%s\n' "$hosts" | awk -v n="$name" \
      '{ for (i = 2; i <= NF; i++) if ($i == n) { print $1; exit } }')"
    if [ -z "$want" ]; then
      # Not a failure of any kind: with no extra_hosts entry the name resolves
      # through Docker's DNS, which is how this stack worked before the override.
      warn "${hoster}'s /etc/hosts has no \"${name}\" entry — nothing is pinned there, so there is nothing to drift."
      continue
    fi
    have="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$peer" 2>/dev/null | head -1 || true)"
    if [ -z "$have" ]; then
      warn "Could not read ${peer}'s address, so the pin check could not compare \"${name}\"."
      continue
    fi
    if [ "$want" = "$have" ]; then
      ok "${name} pinned to ${want} by ${hoster}, and ${peer} holds it"
      continue
    fi
    drifted="${drifted:+${drifted}; }${name}: ${hoster} dials ${want}, ${peer} answers on ${have}"
    # The tell for WHY: a container compose created with a pin carries that pin in
    # IPAMConfig. Null means the engine allocated the address, so whatever wrote
    # these two containers did not read the override.
    ipam="$(docker inspect -f '{{json .NetworkSettings.Networks}}' "$peer" 2>/dev/null || true)"
    case "$ipam" in
      *'"IPAMConfig":null'*|*'"IPAMConfig": null'*) outside="${outside:+$outside, }${peer}" ;;
    esac
  done <<EOF
db    ${DB_CONTAINER}    ${API_CONTAINER}
redis ${REDIS_CONTAINER} ${API_CONTAINER}
EOF

  [ -n "$drifted" ] || return 0

  local cause=""
  if [ -n "$outside" ]; then
    cause="${outside} carry no IPAMConfig entry, which means docker compose did not create them, so the pin in docker-compose.override.yml never reached them."
  fi
  if [ "$REHEARSE" = 1 ]; then
    warn "A real run would STOP right here: a pinned address has drifted, so the ERP is dialling the wrong container."
    printf '     %s\n' "$drifted"
    [ -z "$cause" ] || printf '     %s\n' "$cause"
    return 0
  fi
  die "A pinned address has drifted, so ${API_CONTAINER} is dialling the wrong container." \
    "$drifted" \
    "$cause" \
    "Deploying cannot fix this: this script recreates only ${API_CONTAINER} and ${WEB_CONTAINER}, so no run of it — however many times — moves the other two back onto their pins." \
    "Nothing has been deployed: the clinic still runs ${RUNNING_DESC}." \
    "To heal it (measured on this box 2026-11-26: under a minute, and the api recovers without a restart):" \
    "  mkdir -p /tmp/care-deploy.lock" \
    "  docker stop -t 20 ${DB_CONTAINER} ${REDIS_CONTAINER} && docker rm ${DB_CONTAINER} ${REDIS_CONTAINER}" \
    "  docker compose -p ${PROJECT_NAME} up -d --no-deps db" \
    "  docker compose -p ${PROJECT_NAME} up -d --no-deps redis" \
    "  rm -f /tmp/care-deploy.lock/pid && rmdir /tmp/care-deploy.lock" \
    "Stop BOTH before starting either: recreating one alone asks the engine to give the database the address the cache still holds, and that is refused. Then run this again — the line above turns green."
}

# Stamp the commit being deployed into .env, so the build that follows bakes the
# right value. GIT_COMMIT is a *build* argument (compose `args:` → Dockerfile
# `ARG GIT_COMMIT`), copied into the image while it is built — after `dc build`
# it is too late for that image, which is why this runs before it and nowhere
# else. scripts/build-identity.mjs resolves the commit from the build context's
# own .git and compares the two; a disagreement is what /api/health reports as
# staleStampDetected. Measured on the clinic's box 2026-11-12: .env still named the
# commit the 2026-11-11 deploy had stamped (876009017d39…) while the running image
# was the 939ba3474204 one, and /api/health said staleStampDetected=true. Only the
# old deploy-synology.sh refreshed this key (its own upsert_env_key line).
#
# .env holds the clinic's secrets, so not one byte of it is printed here. The
# proof that nothing but GIT_COMMIT moved is a byte comparison of the two files
# with those lines removed from both sides: that yields yes/no, never content.
# A failure is a warning, not a stop — an unstamped deploy costs an honest stale
# flag, and never the deployment the clinic is waiting for.
stamp_env_commit() {
  local sha="$1" f=.env tmp tmp2
  if [ "${#sha}" -ne 40 ] || [ -n "${sha//[0-9a-f]/}" ]; then
    warn "Not stamping .env: the target commit is not a 40-character hex commit sha (got ${#sha} characters)."
    return 1
  fi
  # Replacing a symlink would swap the link itself out and leave the real file
  # untouched, so the stamp would look applied while the build read the old SHA.
  if [ -L "$f" ]; then
    warn ".env is a symlink — not following it; GIT_COMMIT stays as it is."
    return 1
  fi
  # mv hands the new file the owner that wrote it. On a root-owned .env that
  # would quietly make the clinic's secrets belong to whoever deployed.
  # The readable test is not belt-and-braces: an unreadable file makes the
  # `grep` below answer "no GIT_COMMIT key", which takes the append branch, and
  # a `cat` that reads nothing would leave a scratch file holding ONLY the new
  # key — every secret gone, and the comparison below would pass, because both
  # sides strip GIT_COMMIT lines and both would then be empty.
  if [ ! -f "$f" ] || [ ! -r "$f" ] || [ "$(stat -c '%u' "$f" 2>/dev/null)" != "$(id -u)" ]; then
    warn ".env is not a readable regular file owned by $(id -un) — GIT_COMMIT stays as it is."
    return 1
  fi

  tmp=".env.stamp-$$"
  if grep -q '^GIT_COMMIT=' "$f"; then
    # $sha is hex-only by the check above, so it cannot inject a sed expression.
    sed "s|^GIT_COMMIT=.*|GIT_COMMIT=$sha|" "$f" > "$tmp" \
      || { rm -f "$tmp"; warn "Could not rewrite .env — GIT_COMMIT stays as it is."; return 1; }
    # Two lines for one key means compose picks one and the build may read the
    # other. Keep the first, drop the rest — the comparison below only allows
    # GIT_COMMIT lines to differ, so collapsing them is still provably safe.
    if [ "$(grep -c '^GIT_COMMIT=' "$tmp")" -gt 1 ]; then
      tmp2="${tmp}.2"
      awk '/^GIT_COMMIT=/ { if (kept) next; kept = 1 } { print }' "$tmp" > "$tmp2" \
        || { rm -f "$tmp" "$tmp2"; warn "Could not collapse the duplicate GIT_COMMIT lines — nothing written."; return 1; }
      mv -f "$tmp2" "$tmp" \
        || { rm -f "$tmp" "$tmp2"; warn "Could not collapse the duplicate GIT_COMMIT lines — nothing written."; return 1; }
    fi
  else
    # No key yet: append, keeping every existing byte. (A .env whose last line
    # has no newline is rejected by the comparison below rather than merged into
    # one corrupted line — that is the fail-closed answer.)
    { cat "$f"; printf 'GIT_COMMIT=%s\n' "$sha"; } > "$tmp" \
      || { rm -f "$tmp"; warn "Could not append GIT_COMMIT to .env — nothing written."; return 1; }
  fi

  if ! grep -v '^GIT_COMMIT=' "$f" | cmp -s - <(grep -v '^GIT_COMMIT=' "$tmp"); then
    rm -f "$tmp"
    warn "Rewriting GIT_COMMIT would have changed more than that one line — .env stays as it is."
    return 1
  fi
  chmod "$(stat -c '%a' "$f" 2>/dev/null)" "$tmp" 2>/dev/null || true
  if ! mv -f "$tmp" "$f"; then
    rm -f "$tmp"
    warn "Could not put the new .env in place — it stays as it is."
    return 1
  fi
  if [ "$(sed -n 's/^GIT_COMMIT=//p' "$f" | tail -1 | tr -d '[:space:]')" != "$sha" ]; then
    warn ".env does not read back as the commit being deployed; the build will report a stale stamp."
    return 1
  fi
  return 0
}

# "commit":"abc123" out of a JSON body, without a JSON tool the NAS may not have.
# The key must follow `{` or `,`, so a value nested in `build:{…}` is found by
# name and a longer key that merely ENDS in the same word (there is
# `declaredGitCommit` alongside `commit` in this very payload) cannot match.
json_str()  { printf '%s' "$2" | sed -n "s/.*[,{][[:space:]]*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" | head -1; }
json_bool() { printf '%s' "$2" | sed -n "s/.*[,{][[:space:]]*\"$1\"[[:space:]]*:[[:space:]]*\(true\|false\).*/\1/p" | head -1; }

# One value out of the ERP database, through the container that already runs
# psql. SELECT only: a deploy script has no business writing to the clinic's
# data, and the database's own credentials stay inside its container.
db_val() {
  docker exec "$DB_CONTAINER" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "$1"' _ "$1" \
    2>/dev/null | head -1
}

# The app's own backup ledger, read the same way the Backups page reads it.
VERIFIED_BACKUP_WHERE="
  WHERE j.backup_type IN ('FULL','DB') AND l.status = 'success'
    AND l.notes LIKE '%backupProof=v1%' AND l.notes LIKE '%outcome=verified%'"
backup_age_hours() {
  db_val "SELECT ROUND(EXTRACT(EPOCH FROM (now() - max(l.completed_at)))/3600, 2)::text
            FROM backup_job_logs l JOIN backup_jobs j ON j.id = l.job_id ${VERIFIED_BACKUP_WHERE};"
}
backup_when() {
  db_val "SELECT to_char(max(l.completed_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI')
            FROM backup_job_logs l JOIN backup_jobs j ON j.id = l.job_id ${VERIFIED_BACKUP_WHERE};"
}

# awk, because shell arithmetic cannot divide and `bc` is not on the NAS.
older_than_hours()  { awk -v a="${1:-999999}" -v b="$2" 'BEGIN { exit !(a+0 > b+0) }'; }
older_than_minutes() { awk -v a="${1:-999999}" -v b="$2" 'BEGIN { exit !((a+0) * 60 > b+0) }'; }

# The build layers each deploy leaves behind are untagged ("dangling") images,
# and the daemon inventories every one of them when Container Manager starts:
# 1,658 of them on 2026-10-27 made that restart take over six minutes. Two
# deploys on 2026-11-26 left 22, so the pile is this script's own doing and it
# is the right moment to clear it — while the array is otherwise idle.
#
# The deleting lives in scripts/nas-prune-dangling.sh, whose header carries the
# crash measurements and why it uses no `--force`. This function only decides
# WHEN it runs: after the closing banner, because the clinic is already back up
# and a slow delete must never sit between the operator and "DEPLOYMENT
# COMPLETE". It can therefore never fail a deploy — a prune that cannot keep up
# leaves the images and says so.
#
# `--allow-locked` is required, not cosmetic: the script refuses to touch the
# array while /tmp/care-deploy.lock exists, and during a deploy that lock is
# held by us. Skip one deploy with PRUNE_AFTER_DEPLOY=0.
PRUNE_SCRIPT="${PRUNE_SCRIPT:-$DEPLOY_DIR/scripts/nas-prune-dangling.sh}"
post_deploy_prune() {
  if [ "${PRUNE_AFTER_DEPLOY:-1}" = "0" ]; then
    info "PRUNE_AFTER_DEPLOY=0 — leaving this deploy's build layers for another run"
    return 0
  fi
  if [ ! -f "$PRUNE_SCRIPT" ]; then
    warn "No $PRUNE_SCRIPT in the checkout, so the build layers stay."
    warn "That is untidy, not dangerous: nothing was deleted and the deploy is done."
    return 0
  fi
  # The pipeline's status is discarded deliberately. `set -euo pipefail` is in
  # force for the rest of this file, and a helper that dies mid-delete is the one
  # shape of prune that could otherwise be read by the operator as a failed
  # deploy — after the clinic has already switched over to the new commit.
  bash "$PRUNE_SCRIPT" --allow-locked 2>&1 | sed 's/^/  /' || true
  return 0
}

# ── The CARE→HOPE callback route ────────────────────────────────────────────
# CARE's outbox posts to http://hope_hospital_app:5000/api/integration/care-callback
# (integration_partners row 1, `callback_url`). A Docker container name resolves only
# for a container on the same user-defined network, and care-api is on
# `care-erp-github_default` while HOPE's app is on `hope_erp_network` — so every
# attempt died before it left the box. Measured on the clinic NAS 2026-11-28: 3 rows
# `dead` in integration_outbox, `sent=0`, each carrying `getaddrinfo ENOTFOUND
# hope_hospital_app`, and no callback had EVER succeeded while HOPE's own screen went
# on reading SENT_TO_CARE. Attaching care-api to `hope_erp_network` by hand made the
# same receiver answer HTTP 401 to an unsigned probe, and all 3 dead rows delivered on
# their first re-queued attempt at 17:08Z. Name resolution was the whole fault.
#
# Why it belongs in this script and not in a runbook: an attach is a property of the
# CONTAINER, and `compose up -d --no-deps api web` builds a new one. Every deploy
# silently undoes it, and the state it leaves is invisible until a report is due —
# which is exactly how long it stayed unfound this time (six days).
#
# Why HOPE's existing network rather than the shared one that
# deploy/synology/care-hope-network.override.yml would create: that file needs a NEW
# bridge, which needs free space in this box's address pool (33 networks, exhausted
# once already this month) and recreates both stacks to move them onto it. Joining the
# network HOPE already made needs neither, touches nothing on HOPE's side, and is
# re-established by this step alone. `care_hope_net` stays the right shape for a
# topology that must survive a full recreate of both projects at once.
#
# Warn-only, like post_deploy_prune. This runs after the cutover: the clinic is
# already serving the new commit, and a network that will not attach is not a reason to
# report a failed deploy. It states what it did, and the command that fixes the rest.
HOPE_NETWORK="${HOPE_NETWORK:-hope_erp_network}"
HOPE_ALIAS="${HOPE_ALIAS:-hope_hospital_app}"
HOPE_PORT="${HOPE_PORT:-5000}"
hope_link=""
hope_callback_link() {
  local err="" out="" code="" to=""
  if [ "${HOPE_LINK_AFTER_DEPLOY:-1}" = "0" ]; then
    info "HOPE_LINK_AFTER_DEPLOY=0 — leaving $API_CONTAINER off $HOPE_NETWORK"
    hope_link="not checked (HOPE_LINK_AFTER_DEPLOY=0)"
    return 0
  fi
  # The alias and the port are interpolated into a `node -e` string below, so each is
  # measured against the character set its own kind allows and falls back to the
  # shipped value rather than being escaped: an alias with a quote in it is a
  # misconfiguration, and quoting it past the check would run a probe nobody asked for.
  case "$HOPE_ALIAS" in
    ""|*[!A-Za-z0-9._-]*)
      warn "HOPE_ALIAS='${HOPE_ALIAS:0:40}' is not a container name — probing hope_hospital_app."
      HOPE_ALIAS="hope_hospital_app" ;;
  esac
  case "$HOPE_PORT" in
    ""|*[!0-9]*) HOPE_PORT=5000 ;;
  esac

  # A box with no HOPE on it is an ordinary state, not a fault: this repository is
  # deployed elsewhere too. The network name is the test, because that is the thing
  # the attach needs.
  if ! docker network inspect "$HOPE_NETWORK" >/dev/null 2>&1; then
    info "No Docker network named $HOPE_NETWORK here, so there is nothing for $API_CONTAINER to join — CARE has no HOPE to call."
    hope_link="no $HOPE_NETWORK on this box"
    return 0
  fi

  # Idempotent because it runs on every deploy: the attach from the last one is
  # still there whenever compose left the container alone, and the engine then
  # refuses with a message naming it. The match on that message is a courtesy, not
  # the verdict — the probe below is what decides, so a refusal worded differently
  # costs one extra line rather than a wrong answer.
  err="$(docker network connect "$HOPE_NETWORK" "$API_CONTAINER" 2>&1 || true)"
  case "$err" in
    "")       ok "$API_CONTAINER attached to $HOPE_NETWORK" ;;
    *already*) ok "$API_CONTAINER was already on $HOPE_NETWORK" ;;
    *)        warn "The engine refused $HOPE_NETWORK: ${err:0:180}"
              warn "Fix with:  docker network connect $HOPE_NETWORK $API_CONTAINER" ;;
  esac

  # The callback path itself, not a health endpoint: 401 means the receiver refused
  # an unsigned request, and 404 means no GET route matched. Either is a proven
  # route — a status line is HOPE's server answering, which is the half that was
  # missing for six days. Only a resolution or connection error means CARE still
  # cannot reach it. `timeout` bounds it because the daemon is the thing most likely
  # to be slow at this moment in a deploy, and only a LABELLED status counts, the
  # lesson scripts/hope-route-probe.mjs records (an unanchored three-digit match once
  # reported `HTTP 319` for a request that took 319 ms). Nothing is sent: no
  # signature, no body, no event, so this can never deliver or duplicate a report.
  command -v timeout >/dev/null 2>&1 && to="timeout 25"
  out="$($to docker exec "$API_CONTAINER" node -e "fetch('http://${HOPE_ALIAS}:${HOPE_PORT}/api/integration/care-callback').then((r)=>console.log('HTTP '+r.status)).catch((e)=>console.log('ERR '+((e.cause&&e.cause.code)||e.name||e.message)))" 2>&1 || true)"
  # `|| true` on both reads, not tidiness: this file runs under `set -euo
  # pipefail`, and `head -1` closing a pipe early makes the pipeline die with 141
  # (measured here: `b=$(yes | sed -n s/^/x/p | head -1)` ends the script). A
  # bookkeeping line about a second integration must not stop a deploy at the point
  # where the clinic is already running the new commit.
  code="$(printf '%s\n' "$out" | sed -n 's/.*HTTP \([0-9]\{3\}\).*/\1/p' | head -1 || true)"
  if [ -n "$code" ]; then
    ok "$API_CONTAINER reaches $HOPE_ALIAS:$HOPE_PORT — it answered HTTP $code, so CARE's callbacks can be delivered"
    hope_link="proven: $HOPE_ALIAS:$HOPE_PORT answers HTTP $code"
    return 0
  fi
  warn "CARE cannot reach HOPE from $API_CONTAINER yet (${out:0:140}). Callbacks will dead-letter in integration_outbox: HOPE must be running and reachable as $HOPE_ALIAS on a network $API_CONTAINER belongs to."
  warn "Diagnose with:  node scripts/hope-route-probe.mjs --container $API_CONTAINER --dns $HOPE_ALIAS --dns-port $HOPE_PORT"
  hope_link="NOT reachable: $(printf '%s' "${out:-the probe returned nothing}" | tr -d '\n' | cut -c1-60 || true)"
  return 0
}

main() {
  printf '%s═══════════════════════════════════════════════════════════%s\n' "$BOLD" "$NC"
  printf '  CARE ERP DEPLOYMENT%s\n' "$([ "$REHEARSE" = 1 ] && printf ' — %sREHEARSAL (no deploy)%s' "$YELLOW" "$NC")"
  printf '  Target : %s\n' "$TARGET_REF"
  printf '  Started: %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  if [ "${CARE_DEPLOY_REEXEC:-}" = 1 ]; then
    printf '  Note   : run 2 of 2 — re-executed by the deploy that moved this checkout\n'
  fi
  printf '%s═══════════════════════════════════════════════════════════%s\n\n' "$BOLD" "$NC"

  # ── 1/6 Environment ────────────────────────────────────────────────────────
  info "1/6  Environment"
  [ -d "$DEPLOY_DIR" ] || die "Checkout not found at $DEPLOY_DIR." \
    "This script is the NAS deploy path. If the checkout moved, set DEPLOY_DIR=/path/to/checkout."
  cd "$DEPLOY_DIR"
  command -v docker >/dev/null 2>&1 || die "docker is not on PATH even after this script adds /usr/local/bin." \
    "On Synology, Docker must be installed from Package Center (Container Manager) before a deploy can run."
  docker compose version >/dev/null 2>&1 || die "'docker compose' is not available."
  [ -f .env ] || die "No .env in $DEPLOY_DIR." \
    "Deploying without it would use the sample values in docker-compose.yml, which is worse than not deploying."

  # Two migrations at once is how a half-applied schema happens. The migration
  # container takes a database lock; this stops two operators on two terminals
  # from ever reaching it.
  #
  # The pid recorded here is `$$`, the script's own process — which is what an
  # operator typing `ps` recognises, and what the message below is for. Note it is
  # NOT the pid of the subshell that actually made the directory: `main` runs
  # inside the `main "$@" | tee "$LOG"` pipeline at the bottom of this file, so
  # every lock is taken by a subshell whose pid bash does not report as `$$`. That
  # is harmless while one process owns one lock, and it is why step 3's handover
  # gives the lock up instead of trying to recognise it again — see the note there.
  #
  # There is deliberately no `trap ... EXIT` beside the pid write any more. There
  # was one, and it leaked on the NAS: armed inside `main`, it belonged to a
  # pipeline subshell, and the NAS's bash 4.4.23 does not run those (measured
  # 2026-11-13, both legs: `main | tee` leaves the lock, `main > /dev/null` clears
  # it; bash 5.3 fires either way, which is why no test box ever saw it). Three
  # deploys that day each left the lock behind, and because the recovery guard
  # refuses to act while it exists, the clinic's post-daemon-restart protection sat
  # disarmed for 106 five-minute ticks. The release now lives at the bottom of this
  # file, where `$$` is the pid written here and every exit path arrives — `die`
  # only ends the subshell, so the parent always reaches it.
  if ! mkdir /tmp/care-deploy.lock 2>/dev/null; then
    die "Another deploy is already running." \
      "Its process id: $(cat /tmp/care-deploy.lock/pid 2>/dev/null || echo unknown)" \
      "If that deploy died mid-run and you have confirmed nothing is running:" \
      "  rm -f /tmp/care-deploy.lock/pid && rmdir /tmp/care-deploy.lock" \
      "(rmdir alone cannot work: the holder writes its pid INSIDE the directory.)"
  fi
  printf '%s' "$$" > /tmp/care-deploy.lock/pid
  if [ -n "$(docker ps --filter "name=${MIGRATE_CONTAINER}" --filter status=running -q 2>/dev/null)" ]; then
    die "A migration container is running right now." \
      "Watch it finish rather than starting a second:  docker logs -f ${MIGRATE_CONTAINER}"
  fi
  ok "Environment ready (docker, compose, .env, no deploy in progress)"

  # ── 2/6 Record exactly what is deployed now ────────────────────────────────
  info "2/6  What is deployed now"
  PRE_SHA="$(git rev-parse HEAD)"
  ROLLBACK_TAG="rollback-${RUN_ID}"
  PRE_API_IMAGE="$(docker inspect --format '{{.Image}}' "$API_CONTAINER" 2>/dev/null || echo "-")"
  PRE_DB_STATE="$(docker inspect --format '{{.Id}} {{range .Mounts}}{{.Name}} {{end}}' "$DB_CONTAINER" 2>/dev/null || echo "-")"
  HOST_PORT_NO="$(host_port)"
  # The containers are asked what they run, because that is the only honest
  # answer to the heading above. `git rev-parse HEAD` names the CHECKOUT, and the
  # two separate by design inside this script's own life: step 3 fast-forwards the
  # checkout before any image is rebuilt, and when that move rewrote this file the
  # re-exec leg re-runs step 2 from the NEW checkout. Measured on the NAS in
  # /volume1/docker/care-deploy-logs/deploy-20261123T044315Z.log, the "run 2 of 2"
  # of a `--check` rehearsal of PR #1425: it printed `commit 35818265…` under
  # "What is deployed now" while care-api was still serving fccc0248a747, and
  # closed with "the clinic is still running the images from 35818265". The run
  # that re-exec'd it had got the same line right, because its checkout had not
  # moved yet. Believing the second one means waiting for code that is not live.
  # Where the API cannot answer, say so — do not fall back to Git.
  pre_health_body="$(curl -fsS --max-time 5 "http://127.0.0.1:${HOST_PORT_NO}/api/health" 2>/dev/null || true)"
  RUNNING_SHA="$(json_str commit "$pre_health_body")"
  if [ -n "$RUNNING_SHA" ]; then
    RUNNING_DESC="${RUNNING_SHA} (asked of the containers, not read from Git)"
    printf '     %-26s %s\n' "running commit" "${RUNNING_SHA}"
  else
    RUNNING_DESC="unknown — /api/health reported no commit, so this run cannot name the running commit from a container"
    printf '     %-26s %s\n' "running commit" "unknown — /api/health reported no commit"
  fi
  printf '     %-26s %s\n' "checkout HEAD" "$PRE_SHA ($(git rev-parse --abbrev-ref HEAD))"
  if [ -n "$RUNNING_SHA" ] && [ "${PRE_SHA:0:${#RUNNING_SHA}}" != "$RUNNING_SHA" ]; then
    printf '     %-26s %s\n' "checkout vs running" "differ: Git holds $(git rev-parse --short "$PRE_SHA"), the API reports ${RUNNING_SHA}"
  fi
  printf '     %-26s %s\n' "care-api image" "${PRE_API_IMAGE:0:19}"
  printf '     %-26s %s\n' "care-db identity" "${PRE_DB_STATE:0:60}"
  printf '     %-26s %s\n' "ERP port" "$HOST_PORT_NO"

  # The tree must be clean or `merge --ff-only` lands in the middle of someone's
  # edit. Two tracked files are exempt because a deploy pipeline generates them:
  # care-schema-verify rewrites STARTUP_SCHEMA_VERIFICATION.md on every run, and
  # deploy-synology.sh stamps the running commit into version.json — so a checkout
  # that has ever been deployed through Container Manager carries a version.json
  # that HEAD does not. Measured 2026-11-14: that single file stopped `deploy.sh`
  # and `deploy.sh --check` twice in one morning, on a checkout with no human edit
  # in it. Neither file is a person's work, so both are copied into the log dir and
  # restored — reversible — rather than reset. Anything else is hand work and is
  # never overwritten.
  local status_raw dirty
  status_raw="$(git status --porcelain)"
  dirty="$(printf '%s\n' "$status_raw" | grep -v -E '^ M (STARTUP_SCHEMA_VERIFICATION\.md|version\.json)$' || true)"
  if [ -n "$dirty" ]; then
    printf '%s\n' "$dirty" | sed 's/^/     /'
    die "The checkout holds changes that are not this script's own output (listed above)." \
      "A deploy never overwrites hand work. Commit it, or move it aside, then run again." \
      "Do not reach for 'git clean -fd' or 'git reset --hard' to make the message go away."
  fi
  cp STARTUP_SCHEMA_VERIFICATION.md "${LOG_DIR}/schema-report-before-${RUN_ID}.md" 2>/dev/null || true
  if printf '%s\n' "$status_raw" | grep -q '^ M version\.json$'; then
    cp version.json "${LOG_DIR}/version-before-${RUN_ID}.json" 2>/dev/null || true
    git checkout -- version.json
    ok "Build stamp version.json set aside (copy in the log dir) so it cannot block the fast-forward"
  fi
  ok "Working tree clean (the generated schema report is set aside in the log dir)"

  # ── 2b/6 Pinned addressing ────────────────────────────────────────────────
  # Before the checkout moves, and long before anything is built. A drifted pin
  # leaves the ERP dialling the wrong container — data-dead while every tile says
  # healthy — and the instrument that used to notice first was the migration
  # pre-flight below, which reports a database that "did not become ready" and
  # names the wrong thing entirely. Measured 2026-11-26, 03:00 IST.
  # See pinned_address_drift() for why this one is allowed to stop a deploy.
  echo ""
  info "2b/6  Pinned addressing"
  pinned_address_drift

  # ── 3/6 What would this deploy apply? ──────────────────────────────────────
  info "3/6  Code and migrations to apply"
  git fetch --quiet origin
  if ! git merge --ff-only "$TARGET_REF" >/dev/null; then
    die "Cannot fast-forward to $TARGET_REF." \
      "The checkout has diverged from it, or that ref does not exist. Nothing was built or restarted." \
      "Look with:  git -C $DEPLOY_DIR status ; git -C $DEPLOY_DIR log --oneline -5"
  fi
  POST_SHA="$(git rev-parse HEAD)"
  if [ "$POST_SHA" = "$PRE_SHA" ]; then
    ok "Already at $TARGET_REF ($(git rev-parse --short HEAD)) — no new code"
  else
    ok "$(git rev-parse --short "$PRE_SHA") → $(git rev-parse --short "$POST_SHA")  $(git log --format=%s -1)"
    printf '     %s commit(s), %s file(s) changed\n' \
      "$(git rev-list --count "$PRE_SHA".."$POST_SHA")" \
      "$(git diff --name-only "$PRE_SHA".."$POST_SHA" | wc -l | tr -d ' ')"
  fi

  # ── If that fast-forward moved this very script, run the script that is on disk
  # Nothing destructive has happened yet — no tag pinned, no .env stamped, no
  # image built, no container named — so handing the run to the new text costs a
  # repeat of steps 1–3 and nothing else, and it is the only way the gates that
  # this commit contains can ever gate a deploy. Both production runs below died
  # in the opposite order: new code in the images, old gate in the process.
  #
  # The re-executed run writes its own deploy-<new run id>.log and keeps flowing
  # into this one too, because the outer `| tee` is still attached: two files,
  # one continuous record.
  if [ "$SELF_LOADED" != "$(self_fingerprint)" ]; then
    if [ "${CARE_DEPLOY_REEXEC:-}" = 1 ]; then
      # Already run 2 and the file moved again: something is rewriting this
      # checkout from under us. Say it and carry on with what is loaded — an
      # exec loop is worse than a deploy whose gate may be a commit old.
      warn "deploy.sh changed AGAIN after re-executing — continuing with the text already loaded."
      warn "Check what is writing into $DEPLOY_DIR between steps."
    else
      info "The fast-forward rewrote deploy.sh; this process is still executing the previous commit's text."
      printf "     Re-running from the checkout's current script, same arguments.\n"
      export CARE_DEPLOY_REEXEC=1
      # Give the lock up before the handover, because `exec` cannot carry it. The
      # new bash takes its own lock inside a DIFFERENT pipeline subshell, so no
      # comparison of "is this pid mine?" can ever match across the handover —
      # measured in the harness, where the re-executed run stopped its own deploy
      # with "Another deploy is already running". Releasing is the honest shape:
      # the lock was this run's, and the run is ending. If some other operator
      # wins the instant between the rmdir and the exec, the new run stops on
      # their lock, which is the answer a clinic wants — not a race this script
      # papers over by trusting a pid.
      rm -f /tmp/care-deploy.lock/pid
      rmdir /tmp/care-deploy.lock 2>/dev/null || true
      # ORIG_ARGS, not "$@": the parse loop shifted the real argv away before main()
      # was even called, so `"$@"` here is empty and the handover would start a
      # run with no arguments at all. Measured on the clinic's box 2026-11-14
      # 21:33 IST: `deploy.sh --check` re-exec'd as a real deploy, built every
      # image, pinned a rollback tag and cut the clinic over — a rehearsal that
      # deployed. The same loss would swap a named commit target for origin/main;
      # only --approve-destructive fails safe, by asking the operator twice.
      exec bash "$SELF_SRC" ${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}
    fi
  fi

  # Ask the migration container. `--check` reports without acquiring the lock,
  # writing the ledger or executing a single statement, and it answers with the
  # same verdict the real run would reach.
  #
  # --no-deps matters here: compose would otherwise be free to start the `db`
  # service to satisfy `depends_on`. care-db is already running in this clinic,
  # and a code deploy must never be the thing that touches it. If it is NOT
  # running, the check simply cannot connect and stops the deploy below — which
  # is the right answer, not a surprise database start.
  local check_rc=0
  dc run --rm -T --no-deps db-patch-v2 --check >"$CHECK_OUT" 2>&1 || check_rc=$?
  if [ "$check_rc" -ne 0 ]; then
    sed -n '1,30p' "$CHECK_OUT" | sed 's/^/     /'
    case "$check_rc" in
      12) die "An applied migration file no longer matches what this database ran." \
              "The real run would stop on this too — it means the commit edits history, not that the deploy is broken." \
              "Revert the edit and deploy again. See docs/HOW_TO_ADD_DB_MIGRATIONS.md." ;;
      13) die "No migration files were found at all." \
              "That is a broken bind mount, not an empty deploy. Check ./lib/db/drizzle and ./migrations exist in $DEPLOY_DIR." ;;
      *)  die "The migration pre-flight could not complete (exit ${check_rc})." \
              "An unchecked database is never a green light, so nothing has been deployed." \
              "Read the output above; the usual cause is care-db not being healthy yet." ;;
    esac
  fi
  local verdict pending changed schema_changing destructive ledger fresh_install
  verdict="$(sed -n 's/^CHECK_VERDICT //p' "$CHECK_OUT" | head -1)"
  pending="$(printf '%s' "$verdict" | sed -n 's/.*pending=\([0-9][0-9]*\).*/\1/p')"
  changed="$(printf '%s' "$verdict" | sed -n 's/.*changed=\([0-9][0-9]*\).*/\1/p')"
  # 'pending=all' (no ledger yet) has no number, and no number means "run it".
  [ -n "$pending" ] || pending=1
  [ -n "$changed" ] || changed=0
  schema_changing="$(sed -n 's/^CHECK_SCHEMA_CHANGING //p' "$CHECK_OUT" | head -1)"
  destructive="$(sed -n 's/^CHECK_DESTRUCTIVE //p' "$CHECK_OUT" | head -1)"
  ledger="$(sed -n 's/^CHECK_LEDGER //p' "$CHECK_OUT" | head -1)"
  # Silence is not "up to date". Every gate below reads one of these four lines,
  # so a check that exits 0 without printing them would have the script decide a
  # production migration from nothing. The verdict lines are the contract between
  # this script and docker/db-patch-entrypoint.sh; if one is absent, stop.
  local missing=""
  [ -n "$verdict" ]         || missing="$missing CHECK_VERDICT"
  [ -n "$schema_changing" ] || missing="$missing CHECK_SCHEMA_CHANGING"
  [ -n "$destructive" ]     || missing="$missing CHECK_DESTRUCTIVE"
  [ -n "$ledger" ]          || missing="$missing CHECK_LEDGER"
  if [ -n "$missing" ]; then
    sed -n '1,20p' "$CHECK_OUT" | sed 's/^/     /'
    die "The migration check exited ${check_rc} but printed no verdict (missing:${missing})." \
      "Nothing has been deployed. This script and docker/db-patch-entrypoint.sh ship in the same commit — an output without those lines means the container ran a different entrypoint than the one in $DEPLOY_DIR/docker/."
  fi
  fresh_install=0
  if [ "$ledger" = "absent" ] || printf '%s' "$verdict" | grep -q 'pending=all'; then fresh_install=1; fi

  ok "Checked database $(sed -n 's/^CHECK_DATABASE //p' "$CHECK_OUT" | head -1) (identity: $(sed -n 's/^CHECK_IDENTITY //p' "$CHECK_OUT" | head -1))"
  printf '     %s\n' "${verdict:-no verdict line}"
  if [ "$pending" = "0" ]; then
    ok "Nothing pending — the migration container will not be run"
  else
    warn "${pending} migration(s) would be applied:"
    sed -n 's/^CHECK_PENDING /     /p' "$CHECK_OUT" | head -20
    [ "$changed" = "0" ] || warn "${changed} applied file(s) changed — the real run stops on those"
  fi

  # ── 4/6 Backup evidence, only when the schema is at stake ──────────────────
  info "4/6  Backup evidence"
  if [ "$pending" = "0" ]; then
    ok "No migration to apply, so no backup is required for this deploy"
  elif [ "$fresh_install" = "1" ]; then
    warn "This database has never been migrated by care-db-patch-v2 — treated as a fresh install, so there is nothing to back up first."
    warn "If that is wrong and this is a live database reached by another path, STOP now and check CHECK_IDENTITY in $CHECK_OUT."
  else
    local age when
    age="$(backup_age_hours || true)"
    when="$(backup_when || true)"
    if [ "$destructive" = "yes" ]; then
      # Data that a restore would not win back. This is the one case where the
      # nightly job is not enough: the backup must be taken for THIS deploy, and
      # a person must say so in words that end up in the log.
      printf '     newest verified database backup: %s\n' "${when:-none}"
      if [ "$REHEARSE" = 1 ]; then
        warn "Rehearsal: destructive migration detected — a real run would require a fresh verified backup and --approve-destructive."
      else
        if [ -z "$age" ] || older_than_minutes "$age" "$FRESH_BACKUP_MAX_AGE_MINUTES"; then
          die "A pending migration drops or rewrites data, and the newest VERIFIED backup is '${when:-none}' (limit: ${FRESH_BACKUP_MAX_AGE_MINUTES} minutes)." \
            "Take one now, in the ERP: Backups page → the DB job → Run now, and wait for it to report verified." \
            "Then run this command again. Nothing has been deployed."
        fi
        if [ -z "$APPROVE_DESTRUCTIVE" ]; then
          printf '\n     Lines in the pending migration that make it destructive:\n'
          sed -n 's/^CHECK_DESTRUCTIVE_EVIDENCE /       /p' "$CHECK_OUT" | head -25
          die "A destructive migration needs the operator's approval in words." \
            "Read the lines above, and if this is what the migration is meant to do:" \
            "  $0 --approve-destructive \"why this is safe\"" \
            "Nothing has been deployed. The backup gate passed (${when}, ${age}h old)."
        fi
        warn "DESTRUCTIVE MIGRATION APPROVED: $APPROVE_DESTRUCTIVE"
      fi
    elif [ "$schema_changing" = "yes" ]; then
      if [ -z "$age" ]; then
        die "This deploy changes the schema, but no VERIFIED database backup could be read from the ERP's own job log." \
          "Expected: the nightly encrypted backup, decrypt-verified and recorded in backup_job_logs." \
          "Take one from the Backups page (or wait for tonight's job) and run this again."
      fi
      printf '     newest verified database backup: %s (%sh old, limit %sh)\n' "$when" "$age" "$BACKUP_MAX_AGE_HOURS"
      if older_than_hours "$age" "$BACKUP_MAX_AGE_HOURS"; then
        die "The backup is older than ${BACKUP_MAX_AGE_HOURS}h, so it does not cover today's patients." \
          "Take a backup from the Backups page, wait for it to report verified, then run this again." \
          "The limit is yours to change if you have a different restore plan: BACKUP_MAX_AGE_HOURS=…"
      fi
      ok "Schema-changing deploy is covered by a verified backup"
    else
      ok "Pending migrations change no schema — no backup required"
    fi
  fi

  # ── 4b/6 Static addressing ─────────────────────────────────────────────────
  # Before the rehearsal stops, and before anything is built: a pinned address
  # the engine will not hand out does not fail the deploy, it fails the
  # recreate, and the recreate is the one step that leaves the clinic with
  # nothing at all. Cheapest possible moment to learn that is while the
  # containers are still the ones the clinic is using.
  echo ""
  info "4b/6  Static addressing"
  static_addressing_preflight

  # ── 5/6 Rehearsal stops here ───────────────────────────────────────────────
  info "5/6  What a real run would do"
  local free_gb
  free_gb="$(df -Pm "$DEPLOY_DIR" | awk 'NR==2 { printf "%.1f", $4/1024 }' 2>/dev/null || echo "")"
  [ -n "$free_gb" ] && printf '     free space: %s GB\n' "$free_gb"
  printf '     build   : api, web, schema-verify\n'
  printf '     stamp   : GIT_COMMIT=%s in .env first (that key only, and no value of any other key is read)\n' "${POST_SHA:0:12}"
  printf '     migrate : %s\n' "$([ "$pending" = 0 ] && echo 'skipped (nothing pending)' || echo "$pending file(s)")"
  printf '     verify  : schema-verify, always\n'
  printf '     restart : %s and %s only (--no-deps; never %s)\n' "$API_CONTAINER" "$WEB_CONTAINER" "$DB_CONTAINER"
  printf '     confirm : /api/health reports commit %s, plus %s/erp/\n' "${POST_SHA:0:12}" "http://127.0.0.1:${HOST_PORT_NO}"
  printf '     hope    : attach %s to %s and prove %s:%s answers from inside it (warn-only)\n' "$API_CONTAINER" "$HOPE_NETWORK" "$HOPE_ALIAS" "$HOPE_PORT"
  if [ "$REHEARSE" = 1 ]; then
    # The engine is asked even in rehearsal: the point of --check is to predict
    # what a real run does, and a run that stops on a wedged daemon is exactly
    # the surprise the rehearsal exists to remove. It stops nothing here.
    daemon_probe rehearse
    printf '\n%s═══════════════════════════════════════════════════════════%s\n' "$BOLD" "$NC"
    ok "REHEARSAL COMPLETE — nothing was built, migrated, restarted or stopped"
    printf '  The checkout moved %s → %s so the migration files could be read.\n' \
      "$(git rev-parse --short "$PRE_SHA")" "$(git rev-parse --short "$POST_SHA")"
    printf '  The clinic is still running %s\n' "$RUNNING_DESC"
    printf '  To deploy for real:  %s\n\n' "$0"
    return 0
  fi

  # ── 6/6 Pin the rollback, then build ───────────────────────────────────────
  info "6/6  Pinning rollback tags"
  if [ "$PRE_API_IMAGE" != "-" ]; then
    docker tag "${PROJECT_NAME}-api:latest" "${PROJECT_NAME}-api:${ROLLBACK_TAG}" \
      || warn "Could not tag the current api image — rollback by tag will not be possible"
    docker tag "${PROJECT_NAME}-web:latest" "${PROJECT_NAME}-web:${ROLLBACK_TAG}" \
      || warn "Could not tag the current web image — rollback by tag will not be possible"
    ok "Rollback pinned: ${PROJECT_NAME}-{api,web}:${ROLLBACK_TAG}"
  else
    warn "No ${API_CONTAINER} is running: first deploy, so there is nothing to roll back to"
    ROLLBACK_TAG=""
  fi

  echo ""
  # Asked before .env is stamped, not just before the build: a box whose engine
  # cannot answer `docker ps` in milliseconds is not going to be built on, and
  # the clinic's secrets file has no reason to be rewritten by a run that stops.
  daemon_probe real

  info "Stamping the build identity into .env"
  if stamp_env_commit "$POST_SHA"; then
    ok "GIT_COMMIT is now ${POST_SHA:0:12} — the images built next carry the commit being deployed"
  else
    # stamp_env_commit has just said why. The deploy is not in danger: an
    # unstamped image flags its OWN identity as stale, which is an honest
    # warning, and the commit check after the cutover proves the running code
    # from the build context regardless of what .env says.
    warn "Continuing the deploy: GIT_COMMIT keeps the value it had, so /api/health will"
    warn "report staleStampDetected=true. That is the flag working, not a fault — the code"
    warn "is still verified below. Fix .env and deploy again to clear the stamp."
  fi

  echo ""
  info "Building (2-5 minutes; the clinic keeps running on the current images)"
  # db-patch-v2 is not built: it is the plain postgres:16-alpine image with this
  # repository's migration files bind-mounted read-only, so the checkout move in
  # step 3 is what updates it.
  if ! dc build api web schema-verify; then
    die "The build failed, so NOTHING was deployed and the ERP was never restarted." \
      "The clinic is still serving ${RUNNING_DESC}. That is what the containers hold, not where Git points, so leave the checkout where it is." \
      "Fix the build and run this script again; it will pick up from the top."
  fi
  ok "Build complete"

  # ── Migrations ─────────────────────────────────────────────────────────────
  echo ""
  if [ "$pending" = "0" ]; then
    ok "Migrations skipped — the ledger already holds these exact checksums"
  else
    info "Applying ${pending} migration(s)…"
    if ! dc run --rm --no-deps db-patch-v2; then
      die "The migration failed. No container was restarted, so the clinic is still running ${RUNNING_DESC}." \
        "The checkout is at $(printf '%.12s' "$POST_SHA") and that is correct — Git is not what is serving the clinic, so leave it alone. Do NOT 'git reset --hard' to undo a migration: the database is not tracked by Git." \
        "Read the output above. care-db-patch-v2 stops BEFORE recording anything it could not apply, and it reverses a part-applied file on its own, so the database is left at a whole migration either way." \
        "The fix is forward: correct or replace the migration in a new commit and deploy again. Never reverse an applied migration by hand — docs/HOW_TO_ADD_DB_MIGRATIONS.md explains how."
    fi
    ok "Migrations applied"
  fi

  # ── Schema verification: read-only, and it runs on every deploy ────────────
  echo ""
  info "Verifying the live schema against every migration file (read-only)…"
  if ! dc run --rm --no-deps schema-verify; then
    die "Schema verification reported drift between the migration files and the live database." \
      "Nothing has been restarted yet, so the clinic is untouched." \
      "Read the detail in $DEPLOY_DIR/STARTUP_SCHEMA_VERIFICATION.md, then either fix the migration or, if this drift is known and reviewed, deploy with the verification gate addressed — never by editing the database by hand."
  fi
  ok "Schema verified"

  # ── Cutover: the only downtime ─────────────────────────────────────────────
  echo ""
  info "Restarting ${API_CONTAINER} and ${WEB_CONTAINER} — downtime starts now"
  T_CUTOVER=$(date +%s)
  # From here on the clinic is running whatever the last command installed, so
  # every failure has to come with the rollback commands in it.
  AFTER_CUTOVER=1
  # --no-deps is the whole point: recreating api and web must not cascade into
  # the database, the cache or the PACS stack.
  dc up -d --no-deps api web

  # ── Verify: both containers, then the endpoints the clinic actually opens ────
  echo ""
  info "Waiting for the ERP to answer (up to ${HEALTH_TIMEOUT}s)"
  state_line() {
    docker inspect --format '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' \
      "$API_CONTAINER" "$WEB_CONTAINER" 2>/dev/null || true
  }
  healthy_count() { state_line | grep -c '^running \(healthy\|none\)$' || true; }
  last_state="$(state_line | tr '\n' ' ')"
  waited=0
  while [ "$(healthy_count)" -lt 2 ] && [ "$waited" -lt "$HEALTH_TIMEOUT" ]; do
    sleep 5; waited=$((waited + 5))
    last_state="$(state_line | tr '\n' ' ')"
    printf '  … %ss  %s\n' "$waited" "$last_state"
  done
  if [ "$(healthy_count)" -lt 2 ]; then
    # Both containers must come up. A healthy api beside an nginx that never
    # started is a brown-out the clinic still experiences as "the ERP is down".
    die "${API_CONTAINER} and/or ${WEB_CONTAINER} did not become healthy within ${HEALTH_TIMEOUT}s (last: ${last_state:-unknown})." \
      "Logs:  docker logs --tail 60 $API_CONTAINER ;  docker logs --tail 60 $WEB_CONTAINER"
  fi
  ok "Containers healthy after ${waited}s"

  base="http://127.0.0.1:${HOST_PORT_NO}"
  if ! curl -fsS --max-time 10 -o /dev/null "${base}/nginx-health"; then
    die "${base}/nginx-health did not answer, so the web container is not serving the clinic."
  fi
  ok "web/nginx answers on port ${HOST_PORT_NO}"
  # /api/healthz is api + database: nginx reached care-api, and care-api reached
  # care-db. It answers 503 while the app is still starting, and starting is not
  # the same as broken — so this polls to a deadline and only then judges. The one
  # curl that used to sit here stopped a healthy deploy at 18:31:34Z on
  # 2026-11-12: the containers reported healthy, /erp/, /api/health and
  # /api/health/schema all answered 200, and readiness alone was still "starting"
  # because that boot's in-process startup work never settled.
  hz_waited=0
  hz_code="000"
  hz_body=""
  while :; do
    hz_resp="$(curl -s --max-time 15 -w $'\n%{http_code}' "${base}/api/healthz" 2>/dev/null || true)"
    hz_code="${hz_resp##*$'\n'}"
    hz_body="${hz_resp%$'\n'*}"
    [ "$hz_code" = "200" ] && break
    [ "$hz_waited" -ge "$READINESS_TIMEOUT" ] && break
    printf '  … %ss  healthz=%s %s\n' "$hz_waited" "$hz_code" "${hz_body:0:120}"
    sleep "$READINESS_POLL"
    hz_waited=$((hz_waited + READINESS_POLL))
  done
  if [ "$hz_code" != "200" ]; then
    case "$hz_body" in
      *'"status":"starting"'*)
        hz_hint="It never left \"starting\" after ${READINESS_TIMEOUT}s, so the in-process startup work is hung, not slow — that is a boot bug, not an outage of the clinic's data: docker logs --tail 200 $API_CONTAINER"
        ;;
      *'"status":"degraded"'*)
        hz_hint="${API_CONTAINER} reached its socket but cannot reach ${DB_CONTAINER} — check the database and the DNS aliases: $(dirname "$DEPLOY_DIR")/recover-after-daemon-restart.sh"
        ;;
      *)
        hz_hint="No usable answer (http $hz_code). Check: docker logs --tail 80 $API_CONTAINER"
        ;;
    esac
    die "${base}/api/healthz is still ${hz_code} after ${READINESS_TIMEOUT}s (${hz_body:0:160}) — the API or its database is unhealthy even though the containers report healthy." \
      "$hz_hint"
  fi
  # The instant the desk can work again, recorded HERE rather than in the summary
  # below. Everything this script does after /api/healthz answers 200 is read-only
  # bookkeeping, and the 2026-11-13 19:36 IST deploy billed all of it as downtime:
  # it printed `67s to healthy` for a window `care-web`'s own access log brackets at
  # about 35s — 9 × 502 from 14:27:04Z while the two containers recreated, then 6 ×
  # 503 (the app's truthful "starting" answer, i.e. this very probe) up to
  # 14:27:33Z — and the script's own counters say 20s of container health plus 15s
  # of readiness. The extra 32s was one 10s-capped /api/health read, the /erp/
  # probe and two docker inspects. The two `date` calls below are milliseconds
  # apart; the clock is there so the next reconstruction starts from a stamp in this
  # log instead of from nginx's.
  T_HEALTHY=$(date +%s)
  HEALTHY_CLOCK=$(date -u +%H:%M:%SZ)
  if [ "$hz_waited" -gt 0 ]; then
    ok "api + database healthy (/api/healthz) after ${hz_waited}s of readiness"
  else
    ok "api + database healthy (/api/healthz)"
  fi

  body="$(curl -fsS --max-time 10 "${base}/api/health" || true)"
  commit="$(json_str commit "$body")"
  stale="$(json_bool staleStampDetected "$body")"
  if [ -z "$commit" ]; then
    die "/api/health did not report a commit, so the running version cannot be confirmed." \
      "Body: ${body:0:240}"
  fi
  info "Running commit reported by the API: ${commit}   (intended: ${POST_SHA:0:12})"
  case "${POST_SHA}" in
    "$commit"*) ok "Verified: the running code is the commit this script deployed" ;;
    *)
      die "The API reports ${commit} but this deploy intended ${POST_SHA:0:12}: the containers are not the images that were just built." \
        "Check:  docker inspect --format '{{.Config.Image}} {{.Image}}' $API_CONTAINER $WEB_CONTAINER" ;;
  esac
  if [ "$stale" = "true" ]; then
    # The image's declared GIT_COMMIT disagrees with the commit its own build
    # context names. This script stamps .env before the build, so on a deploy
    # from here it should be impossible — it means the stamp was refused (see
    # the warnings above) or something other than this script built the image.
    warn "The API flagged its own build identity as stale (staleStampDetected=true)."
    warn "The commit matched above, so the right code IS running; what is unproven is the stamp."
    warn "If the warning above says .env was not stamped, fix .env and deploy again."
  fi

  # The SPA is what the radiologists open; a healthy API behind a broken /erp/ is
  # still an outage.
  if ! curl -fsS --max-time 10 -o /dev/null "${base}/erp/"; then
    die "${base}/erp/ did not answer although the API is healthy." \
      "docker logs --tail 60 $WEB_CONTAINER"
  fi
  ok "ERP UI served at ${base}/erp/"

  # The database must be the container it was, on the volume it was.
  db_now="$(docker inspect --format '{{.Id}} {{range .Mounts}}{{.Name}} {{end}}' "$DB_CONTAINER" 2>/dev/null || echo "-")"
  if [ "$db_now" != "$PRE_DB_STATE" ]; then
    warn "${DB_CONTAINER} is NOT the container this deploy started with:"
    printf '     before: %s\n     after : %s\n' "$PRE_DB_STATE" "$db_now"
    warn "This script never names the db service, so look for another actor (Container Manager, a DSM update, a reboot) — and confirm the data volume is the same one."
  else
    ok "${DB_CONTAINER} untouched — same container, same volume"
  fi
  printf '     restart counts (api web): %s\n' "$(docker inspect --format '{{.RestartCount}}' "$API_CONTAINER" "$WEB_CONTAINER" 2>/dev/null | tr '\n' ' ')"

  # The one integration this script can break without noticing, so it is also the
  # one it puts back. See the block above the function.
  echo ""
  info "Verifying the CARE→HOPE callback route"
  hope_callback_link

  echo ""
  printf '%s═══════════════════════════════════════════════════════════%s\n' "$BOLD" "$NC"
  printf '%s  ✓ DEPLOYMENT COMPLETE%s\n' "$GREEN" "$NC"
  printf '  Commit     : %s  %s\n' "${POST_SHA:0:12}" "$(git log --format=%s -1)"
  printf '  Downtime   : %ss to /api/healthz 200 (readiness passed at %s)\n' "$(( T_HEALTHY - T_CUTOVER ))" "$HEALTHY_CLOCK"
  printf '  Checks     : %ss of read-only verification after it, %ss since the restart\n' "$(( $(date +%s) - T_HEALTHY ))" "$(( $(date +%s) - T_CUTOVER ))"
  printf '  Migrations : %s\n' "$([ "$pending" = 0 ] && echo 'none pending' || echo "$pending applied")"
  printf '  HOPE link  : %s\n' "${hope_link:-not checked}"
  printf '  Rollback   : %s\n' "${ROLLBACK_TAG:-(first deploy — nothing pinned)}"
  printf '  Log        : %s\n' "$LOG"
  printf '%s═══════════════════════════════════════════════════════════%s\n\n' "$BOLD" "$NC"
  rollback_hint
  printf '\nThe checkout now holds the deployed commit. Rolling the IMAGES back leaves\nGit ahead of what is running, which is deliberate: a forward fix is a new commit.\n\n'

  # Last, and only on a deploy that actually built something.
  post_deploy_prune
}

# `|| rc=$?` rather than letting `set -e` abort at the pipeline: the failure path
# is precisely the one that must still give the lock back, and a build that fails
# at step 4 has no business disarming the recovery guard for the rest of the day.
rc=0
main "$@" 2>&1 | tee "$LOG" || rc=$?

# Release OUR lock, from the process whose `$$` step 1 recorded — see the note
# there for why this is not an EXIT trap. It must not touch a lock another deploy
# is holding, which is what the pid comparison is for (it is also what makes a
# refused run safe). After step 3's handover, the exec'd bash runs these same lines
# with its own `$$`, so the run that continues is the one that releases.
if [ "$(cat /tmp/care-deploy.lock/pid 2>/dev/null || true)" = "$$" ]; then
  rm -f /tmp/care-deploy.lock/pid
  rmdir /tmp/care-deploy.lock 2>/dev/null || true
fi

exit "$rc"
