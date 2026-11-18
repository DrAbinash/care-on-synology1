# CARE → emergency pendrive: keeping the stick in step with CARE

**Use this file when a CARE change touches the emergency-billing contracts and you need to know whether the USB stick has to be rebuilt, re-seeded, or both.** It is the checklist that turns "CARE merged" into "the stick in the drawer is the one that speaks today's protocol".

Related: `DS225_EMERGENCY_BILLING_RECONCILIATION_SOP.md` (owner-facing recovery steps), `DS225_EMERGENCY_BILLING_ARCHITECTURE.md`, `CARE_ERP_SECOND_NAS_DISASTER_RECOVERY.md`.

## Why this file exists

Emergency billing is shipped twice from two different repositories:

| | CARE ERP | Ultra-emergency pendrive |
| --- | --- | --- |
| Repo | `DrAbinash/care-on-synology1` | `DrAbinash/disaster-care-erp-pendrive` |
| Local checkout | `C:/Users/abina/Documents/GitHub/care-on-synology1` | `C:/Users/abina/Documents/GitHub/disaster-care-erp-pendrive` |
| Runs on | NAS Docker (`care-api`), plus the DS225+ overlay in `deploy/windows-emergency/` | `127.0.0.1:8898` on whichever PC has the stick inserted |
| CI | 3 GitHub Actions jobs | **None.** Guard tests run only when someone types `npm test` |
| Ships as | image built by `deploy.sh` | `CARE-ULTRA-EMERGENCY.zip`, committed to the repo and unzipped onto the stick |

The stick is not a thin client. It carries a **second copy** of CARE's `lib/emergency-billing` — the code that defines the master-snapshot contract, the 37-column CSV, the JSON package, `EMG-YYYYMMDD-NNNNN`, and the status vocabulary. So a CARE merge that changes that library is only half of a release: the other half is a vendor sync, a pack, and a person walking the zip to a USB drive.

Without a written rule, the failure mode is silent and asymmetric. The stick keeps billing correctly (it is deliberately offline-first), and the mismatch only surfaces at reconciliation — usually as an import that refuses the payload, or as a device that still shows `PENDING` on bills CARE already turned into real invoices. Both are recoverable, but only if the stick gets refreshed.

**The rule:** if your CARE PR changes anything in the "trigger files" table below, the same week it merges you also re-sync, re-pack and re-issue the stick. Nothing in CARE's CI will tell you this, which is the entire reason for this document.

## Trigger files: what obligates a stick refresh

| CARE path | What it decides | What the stick needs |
| --- | --- | --- |
| `lib/emergency-billing/src/**` | The wire contracts: snapshot format, CSV columns, JSON package, bill numbering, idempotency, status values, import-status shape (`importStatus.ts`) | **Vendor sync + pack + re-issue.** Mechanically caught by the stick's `src/vendorSync.test.ts`, but only when run locally. |
| `artifacts/api-server/src/routes/emergencyBridge.ts` | The only endpoints a device may call: `/health`, `/master-snapshot`, `/preview-json`, `/import-json`, `/resolve-patient`, `/import-status` (mounted at `/api/emergency-bridge`, see `routes/index.ts`) | **Not vendored. Mirrored by hand** in the stick's `src/server.ts`. Read the route bodies, not just the names. |
| `artifacts/api-server/src/lib/emergencyNasClient.ts` | Where CARE pushes when it believes a bill was reconciled (`/api/internal/mark-reconciled`, void, end-session) | A **127.0.0.1 stick can never be reached by these pushes.** Any new push-side target must have a pull-side equivalent on the stick, or the device will simply never learn the answer. |
| `artifacts/api-server/src/lib/emergencyReconcile*.ts`, `routes/emergencyBilling.ts` | Import, matching classes, `emergency_imported_transactions`, the `deviceSync` field the admin UI reads | Re-import a stick CSV/JSON after the change; re-pack the stick only if a shared contract also moved. |
| `artifacts/api-server/src/lib/emergencyUsbSeed.ts` | The seed zip a super admin downloads (`CARE_ULTRA_EMERGENCY_SEED_YYYYMMDD.zip`) | **Re-seed only** (`E:\data\seed\`), unless the seed *shape* changed — then also re-pack. |
| Tariff / staff / doctor / test catalog data | Prices and directories the stick caches | Re-seed. Not a code release. |
| `deploy/windows-emergency/**` | The DS225+ NAS app, a *third* copy of this surface, same repo | Update in the same CARE PR; it is not the pendrive and does not need packing. |

Everything else in CARE — accounting, radiology, HR, the composer — has no effect on the stick.

<!-- PENDRIVE-BRIDGE-ROUTES: /health /master-snapshot /preview-json /import-json /resolve-patient /import-status -->
The line above is machine-checked by `artifacts/api-server/src/routes/emergencyBridge.pendriveRunbook.sourceContract.test.ts`. It must list exactly the routes `emergencyBridge.ts` registers. If you add or rename one, that test fails until you update it here **and** mirror the route in the stick's `src/server.ts`.

## Procedure A: re-sync, re-pack (AI PC, ~5 minutes)

Run from `C:/Users/abina/Documents/GitHub/disaster-care-erp-pendrive`. It needs a CARE checkout at the commit you are syncing from, with a **clean tree under `lib/emergency-billing`** — `scripts/sync-vendor.mjs` refuses a dirty one on purpose, so an experiment of yours can never be mistaken for a CARE release.

```bash
# 0. CARE must actually contain the change
git -C ../care-on-synology1 fetch origin && git -C ../care-on-synology1 log --oneline -1 origin/main

# 1. copy CARE's lib into lib/emergency-billing/src, rewrite VENDOR-CARE.json
node scripts/sync-vendor.mjs ../care-on-synology1

# 2. prove the copies are byte-identical from the manifest alone
node scripts/sync-vendor.mjs --check

# 3. tests and types (this repo has NO CI; these are the only gate)
npm test
npm run typecheck

# 4. bundle server.mjs, fetch node.exe, build the zip + build stamps
npm run pack

# 5. the zip and its sidecar are proven together by src/buildStamp.test.ts — commit both
git add CARE-ULTRA-EMERGENCY.zip CARE-ULTRA-EMERGENCY.build.json VENDOR-CARE.json lib/ src/ \
&& git commit -m "Sync CARE <care-sha>: <what changed>"
```

`npm run pack` writes `pack-out/CARE-ULTRA-EMERGENCY.zip` and copies it onto the tracked `CARE-ULTRA-EMERGENCY.zip`, alongside `CARE-ULTRA-EMERGENCY.build.json` (input tree hash, zip byte length, sha256, entry list, bundled Node version). On Windows it needs **bsdtar** (`System32\tar.exe`) or Info-ZIP: Git Bash's GNU `tar` cannot write zip, and that exact limitation is how the committed zip once fell three months behind its own `index.html`.

Three files in `lib/emergency-billing/src` are deliberately **not** byte-copies and are recorded as `diverged` in `VENDOR-CARE.json` with the reason: `doctorSearch.ts` (stick-only — searches a cached CSV offline), `index.ts` (generated barrel = CARE's exports plus this repo's modules, rebuilt by the sync and never copied), `seedCsv.ts` (accepts `doctor_name`/`referring_doctor_name` so a mislabelled header during an outage cannot import zero doctors). A sync that suddenly reports more than these three diverged is a bug in the sync, not progress.

## Procedure B: re-issue the physical stick

The stick holds PHI and staff PIN hashes. It is also the only component with no deployment history — you cannot ask a server "what version are you" until you have read its build stamp.

1. Export any pending bills off the old stick first (`export/` files), and confirm they are imported into CARE. Importing is idempotent per `emergency_transaction_uuid`, so a repeat import does not create a second bill.
2. Unzip `CARE-ULTRA-EMERGENCY.zip` onto the stick. Expected root: `BUILD.json`, `README-OPERATOR.txt`, `START-EMERGENCY.bat`, `START-EMERGENCY.sh`, `STOP.txt`, `app`, `data`, `export`, `public`, `receipts`, `runtime`.
3. **Do not delete `data/`.** `data/emergency-store.json` is the ledger of every bill the stick issued. Replace `app`, `public`, `runtime`, `BUILD.json`; leave `data/` and `export/` alone unless you are deliberately retiring the stick.
4. Download a fresh seed as **super admin** — CARE → Settings → Billing → Emergency Billing → *Download USB seed* — and unzip it into `data/seed/` (`tests.csv`, `doctors.csv`, `CARE_EMERGENCY_MASTER_V1.json`). Move the previous seed to `data/seed/old-YYYY-MM-DD/` rather than overwriting it. A regular admin login cannot download this zip; it is master data, not a bill import. Unchecking *Include the patient cache* (or `?patients=0`) ships the same catalogue with `patients: []` — no names, no phone numbers — so the stick searches nobody and every patient is typed at the desk; billing itself still works, and the file is named `..._NO_PATIENTS.zip` so the two cannot be confused in Downloads.
5. Double-click `START-EMERGENCY.bat`, then check the stamp (§"Is my stick current?") before handing it back.

## Procedure C: "Is my stick current?"

Three checks, cheapest first.

```bash
# 1. on the stick itself
cat E:/BUILD.json                    # repoCommit, packedAt, care.pathCommit, node version

# 2. while it is running
curl -s http://127.0.0.1:8898/health # {"ok":true,"service":"care-ultra-emergency-pendrive","build":{...}}
curl -s http://127.0.0.1:8898/api/status | head -c 400   # includes build + masterDataLastSyncedAt/ageBand

# 3. in the repo — does the tracked zip still match its own sidecar?
sha256sum CARE-ULTRA-EMERGENCY.zip   # compare with zipSha256 in CARE-ULTRA-EMERGENCY.build.json
```

`BUILD.json`'s `care.pathCommit` is the answer to "is this stick speaking today's protocol": it is the last CARE commit that touched `lib/emergency-billing`. If CARE has merged emergency-billing commits since it, the stick is stale regardless of how new its own `repoCommit` looks. `VENDOR-CARE.json` in the stick repo records the same thing from the other side (`care.head`, `care.pathCommit`, `syncedAt`, and a sha256 per file).

The stick's UI surfaces the seed age, not the code age: a `masterDataLastSyncedAt` band of weeks means the tariffs are stale even on a freshly packed stick.

## Running two sticks on two PCs at once

Money and patients stay safe with two devices — `emergency_transaction_uuid` is the identity CARE imports on, and `emergency_imported_transactions.emergency_transaction_uuid` has a **unique** index, so two sticks billing the same patient produce two bills and never collide.

The bill *numbers* do collide. Both sticks derive the sequence from their own store (`nextBillNumber()` = highest local `EMG-YYYYMMDD-` number for the day, plus one), so both emit `EMG-20261117-00001`, `-00002`… and CARE has only a **non-unique** index on `original_emg_bill_number`, so nothing rejects the duplicate. It corrupts the paper trail, not the ledger: two different invoices, printed on two similar slips.

Therefore, when a second stick is issued:

- Give each device a disjoint number range with the stick's own admin field, **"First bill number on this stick (two sticks: 1000, 2000 …)"** in the "Against CARE" card (stored as `bill_seq_start`, 0 or 1–99999). `formatEmgBillNumber()` accepts seq **1–99999** padded to 5 digits, so no wire contract changed: stick A keeps the default `0`, stick B is set to `1000`, stick C to `2000`.
- The field is a **floor, not a partition.** It decides only where the day's sequence starts; nothing stops stick A from reaching `-01000` on a day it bills a thousand patients. The ranges below are an agreement between the people at the desks, not something CARE or the stick enforces.
- Record in this table which device owns which range, plus both build stamps:

| Stick | PC / desk | First bill number | Agreed EMG range on a day | stick `repoCommit` | `care.pathCommit` | Issued |
| --- | --- | --- | --- | --- | --- | --- |
| A (in drawer) | Bill desk PC 1 | `0` (default) | `-00001`…`-00999` | `9cfcc75c` | `338a5336` | 2026-11-18 |
| B (packed, not yet at PC 2) | Bill desk PC 2 | `1000` | `-01000`…`-01999` | `9cfcc75c` | `338a5336` | 2026-11-18 |

The two sticks carry the same stamps because they were unpacked from the same zip — what makes them separate ledgers is that B has its own empty `data/` and its own seed download, never a copy of A's store. B spent its first number on that packing check: `EMG-20261118-01000`, left `VOID`, so its first patient bill will be `-01001`.

The field is honoured only by a stick packed from `disaster-care-erp-pendrive` `1aa6e83` (2026-11-18) or later; an older build has no such field and starts at `-00001` no matter what this table says. So before two sticks bill on two PCs at the same time, read `E:/BUILD.json` on both (§"Is my stick current?") and check each `repoCommit`. If either stick is older than that build, **run only one stick at a time.**

## What a stale stick does and does not do

Safe by design:

- Re-importing the same CSV cannot double-bill — the uuid is the idempotency key and `client_ref` is `emg:<uuid>`.
- A stick that cannot parse a CARE response refuses it rather than guessing. This is exactly why `CARE_EMERGENCY_IMPORT_STATUS_V1` is a versioned format in the shared lib: a device flips a bill to `RECONCILED` only on a payload it agreed to.
- The stick refuses to void a bill already `RECONCILED` ("void on CARE instead"), and CARE blocks re-import over `VOID` rows.

Not safe — the reasons to keep the stick current:

- A stale seed means billing at dead tariffs, and the price the patient paid is the one on the slip.
- A `PENDING` label that never clears makes reception re-bill a patient who was already imported, which is how duplicates enter as *different* uuids — the one case idempotency cannot catch.
- A changed `/api/emergency-bridge/*` route that was not mirrored by hand fails at the worst possible moment: after the outage, during reconciliation.

## Definition of done for a CARE emergency PR

- [ ] Any file in the trigger table touched → the stick re-sync/pack/re-issue is done, or written down here as not-yet-done with a date.
- [ ] A new or changed bridge route → mirrored in the stick's `src/server.ts`, and its contract type lives in `lib/emergency-billing/src` so both sides check it.
- [ ] A push-side target added to `emergencyNasClient.ts` → a pull-side equivalent exists, because the stick is unreachable.
- [ ] Operator-visible steps changed → `DS225_EMERGENCY_BILLING_OPERATOR_SOP.md` / `..._RECONCILIATION_SOP.md` updated.
- [ ] A second device was issued → its EMG range and build stamp are in the table above.
