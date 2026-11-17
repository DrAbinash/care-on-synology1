# @workspace/emergency-billing

The wire contracts shared by CARE ERP, the DS225+ emergency app and the USB pendrive: master snapshot format, the 37-column `CARE_EMERGENCY_BILLING_V1` CSV, the JSON package, `EMG-YYYYMMDD-NNNNN` numbering, idempotency by `emergencyTransactionUuid`, the `PENDING`/`VOID`/`RECONCILED` vocabulary, and `CARE_EMERGENCY_IMPORT_STATUS_V1`.

**If you change anything in `src/`, the stick is half-released until someone re-vendors it.** The pendrive is a separate repository (`DrAbinash/disaster-care-erp-pendrive`) holding a byte-for-byte copy of this directory; the copy is provenanced by its `VENDOR-CARE.json` and guarded by that repo's `src/vendorSync.test.ts` — which only runs when someone types `npm test`, because that repo has no CI.

Commands, the trigger list, and how to prove a stick is current: **`docs/CARE_EMERGENCY_PENDRIVE_SYNC_RUNBOOK.md`**.

Also not vendored, and therefore mirrored by hand whenever they move: the `/api/emergency-bridge/*` routes in `artifacts/api-server/src/routes/emergencyBridge.ts`.
