#!/bin/sh
# enable-stamp-accession-from-bill.sh — flip the one switch that lets CARE
# stamp the bill's accession onto blank-accession USG studies in Orthanc.
#
# READ-ONLY BY DEFAULT. Run it with no arguments first: it prints the current
# state and changes nothing. To flip the switch ON, run it with --apply.
# To turn it back off, run it with --rollback.
#
# Run ON THE NAS (ssh abinash@AbinashNAS), as a user that may talk to Docker.
# The DB lives in the care-db container; no file edit and no container restart
# is needed — the flag is re-read by care-api within 30 seconds (cache TTL).
#
# What turning it on changes:
#   When a bill is created, a USG bill holding exactly one USG study gets its
#   accession written into that study's EMPTY AccessionNumber (0008,0050) in
#   Orthanc. The study then links to the bill by accession, which is what lets
#   the reporting studio's finalize pass the ERP's billed-images gate without a
#   per-row confirmation — signed reports then reach the ERP normally.
#   Guards already in the code: never overwrites a non-empty accession,
#   refuses multi-hit/name-only matches, audits every stamp, skips repeats.
#
# Env kill-switch: STAMP_ACCESSION_FROM_BILL in the CARE .env only ever forces
# OFF (values 0/false/no); the DB row below is the authoritative switch.
#
# Measured on this install (2026-11-16): the DB row is FALSE, the env value is
# "true", and the studio↔ERP API keys already match — so this flip is the
# whole switch.

set -eu

FLAG="STAMP_ACCESSION_FROM_BILL"
ENV_FILE="/volume1/docker/care-erp-github/care-on-synology1/.env"

db_query() {
  docker exec care-db psql -U erp -d diagnostic_erp -tAc "$1"
}

show_state() {
  echo "-- feature_flags row"
  db_query "SELECT key || ' | enabled=' || enabled || ' | updated_at=' || updated_at FROM feature_flags WHERE key='$FLAG'"
  echo "-- env kill-switch in .env (only ever forces OFF)"
  grep -E "^${FLAG}=" "$ENV_FILE" || echo "  (unset — allowed)"
}

case "${1:-}" in
  --apply)
    echo "-- flipping $FLAG ON"
    db_query "UPDATE feature_flags SET enabled=true, updated_by='ops-stamp-accession-runbook' WHERE key='$FLAG' RETURNING key || ' -> enabled=' || enabled"
    show_state
    echo "-- ON. Effect within 30 s; applies to USG bills created from now on."
    echo "   Rollback: $0 --rollback"
    ;;
  --rollback)
    echo "-- flipping $FLAG OFF"
    db_query "UPDATE feature_flags SET enabled=false, updated_by='ops-stamp-accession-runbook' WHERE key='$FLAG' RETURNING key || ' -> enabled=' || enabled"
    show_state
    ;;
  *)
    show_state
    echo "-- dry run (nothing changed). To flip ON:  $0 --apply"
    ;;
esac
