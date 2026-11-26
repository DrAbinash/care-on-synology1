#!/bin/bash
# ============================================================================
# CARE NAS — batched dangling-image prune
# Dr. Abinash Kumar, Care Diagnostics, Deoghar
# ============================================================================
# WHY THIS EXISTS
#   Every CARE deploy leaves the layers it replaced as untagged ("dangling")
#   images. Two deploys on 2026-11-26 left 22 of them. Left alone the count
#   reaches four figures — 1,658 on 2026-10-27 — and the daemon inventories
#   every one at Container Manager start, which turned that restart into a
#   six-minute outage of the GUI. Deleting them is pure gain: nothing tagged is
#   touched, so both rollback pins the last deploy took stay exactly where they
#   are.
#
# WHY IT IS BATCHED AND NOT `docker image prune -f`
#   Measured twice, an unbounded delete on this box saturated the array: a
#   single `prune -f` over 1,658 images crashed Container Manager, and a 200-image
#   `docker rmi` batch on 2026-10-28 pushed the disk to 100% and rebooted it. A
#   3-5 GB node build image takes ~85 s to delete, so the cost is I/O time.
#   Default shape here: 4 images per round, 20 s apart, and a 300 s wall budget,
#   which is ~2 minutes for the 22 leaves of a normal two-image deploy.
#
# WHY IT USES NO --force
#   An image a container still references is REFUSED and counted, not removed.
#   `--force` is what turns a tidy-up into pulling the image out from under a
#   running service.
#
# WHAT IT NEVER DOES
#   It never names a container, volume, network or database, never passes `-v`,
#   `down`, `rm`, `rmi -f` or `image prune`, and never runs `docker system df`
#   or any all-layer walk — those are what wedged dockerd on 2026-10-24.
#
# USAGE
#   scripts/nas-prune-dangling.sh                     # defaults
#   scripts/nas-prune-dangling.sh --batch 8 --pause 30 --rounds 4 --budget 600
#   scripts/nas-prune-dangling.sh --allow-locked      # called by a deploy itself
#   PRUNE_AFTER_DEPLOY=0 ./deploy.sh                  # skip it for one deploy
#
# Every knob is also an environment variable (PRUNE_BATCH / PRUNE_PAUSE /
# PRUNE_ROUNDS / PRUNE_BUDGET) so the pace can be changed without editing this
# file, which is what a box with an array that sometimes hates I/O needs.
# PRUNE_SLEEP is the wait command itself; the deploy harness pins it the same way
# it pins every other sleep in this repository, so a scenario cannot turn into a
# 100-second suite stall.
# ============================================================================
set -u

BATCH="${PRUNE_BATCH:-4}"
PAUSE="${PRUNE_PAUSE:-20}"
ROUNDS="${PRUNE_ROUNDS:-6}"
BUDGET="${PRUNE_BUDGET:-300}"
SLEEP_CMD="${PRUNE_SLEEP:-sleep}"
ALLOW_LOCKED=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --batch)  BATCH="${2:-4}"; shift 2 ;;
    --pause)  PAUSE="${2:-20}"; shift 2 ;;
    --rounds) ROUNDS="${2:-6}"; shift 2 ;;
    --budget) BUDGET="${2:-300}"; shift 2 ;;
    --allow-locked) ALLOW_LOCKED=1; shift ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

# A number for each knob, or the arithmetic below fails in the middle of a
# delete run. `set -u` would not catch an empty or a word.
for pair in "BATCH=$BATCH" "PAUSE=$PAUSE" "ROUNDS=$ROUNDS" "BUDGET=$BUDGET"; do
  v="${pair#*=}"
  case "$v" in
    ''|*[!0-9]*) printf '%s must be a number, got: %s\n' "${pair%%=*}" "$v" >&2; exit 2 ;;
  esac
done

dangling() { docker images --filter dangling=true --format '{{.ID}}' 2>/dev/null | wc -l | tr -d ' '; }

START=$(date +%s)
before=$(dangling)
printf 'prune: %s dangling images, batch %s, pause %ss, up to %s rounds, %ss budget\n' \
  "$before" "$BATCH" "$PAUSE" "$ROUNDS" "$BUDGET"

if [ "$before" = "0" ]; then
  printf 'prune: nothing to do\n'
  exit 0
fi

# Called from deploy.sh the lock is HELD by our own parent, which is the whole
# point of --allow-locked. Standalone, a deploy in flight means the daemon is
# busy and the array is not idle, so wait for a better minute rather than fight it.
if [ "$ALLOW_LOCKED" = "0" ] && [ -f /tmp/care-deploy.lock/pid ]; then
  printf 'prune: a deploy holds /tmp/care-deploy.lock — not touching the array now\n'
  exit 0
fi

removed=0
refused=0
round=1
while [ "$round" -le "$ROUNDS" ]; do
  ids=$(docker images --filter dangling=true --format '{{.ID}}' 2>/dev/null | head -"$BATCH")
  if [ -z "$ids" ]; then
    printf 'prune: round %s found nothing left dangling\n' "$round"
    break
  fi
  for id in $ids; do
    if docker rmi "$id" >/dev/null 2>&1; then
      removed=$((removed + 1))
    else
      # Either a container still references it, or it is a parent whose child
      # has not gone yet — both are correct reasons to stop, so move on.
      refused=$((refused + 1))
    fi
    if [ $(( $(date +%s) - START )) -ge "$BUDGET" ]; then
      printf 'prune: %ss budget reached after %s removed — run it again to finish\n' \
        "$BUDGET" "$removed"
      printf 'prune: still %s dangling\n' "$(dangling)"
      exit 0
    fi
  done
  printf 'prune: round %s done (removed %s, refused %s)\n' "$round" "$removed" "$refused"
  [ "$round" -lt "$ROUNDS" ] && "$SLEEP_CMD" "$PAUSE"
  round=$((round + 1))
done

printf 'prune: removed %s, refused %s still-referenced, %s left dangling\n' \
  "$removed" "$refused" "$(dangling)"
[ "$refused" -gt 0 ] && printf 'prune: the refusals are images a container still uses — leave them\n'
exit 0
