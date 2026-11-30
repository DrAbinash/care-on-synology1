# CARE ERP — Deployment Runbook

_Exact steps to deploy CARE ERP on the Synology NAS (Container Manager / `docker compose`), and how to roll back._

---

## 0. Pre-flight (once per environment)
1. `.env` exists next to `docker-compose.yml` with at least: `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `JWT_SECRET`, `SESSION_SECRET`, `ICICI_SECRET_KEY`. See `CARE_ERP_ENVIRONMENT_MATRIX.md`.
2. External DB volume exists: `docker volume create care_main_db_data` (only if not already present — **never** recreate over real data).
3. Optional integrations (Orthanc, OHIF, Ollama, n8n) configured only if in use.

## 1a. Read-only preflight — run this before every deploy

```sh
node scripts/ops-preflight.mjs       # the form that runs on the NAS
pnpm ops:preflight                   # the same thing on a dev box
node scripts/ops-preflight.mjs --json  # machine-readable
```

> **Which shell a command belongs to.** Synology has `node` at `/usr/local/bin/node` but
> **`pnpm` and `npx` are not on PATH** (the toolchain lives under
> `/volume1/@appstore/Node.js_v22/usr/local/bin/`), and `scripts/verify-deployment.mjs` additionally
> `import pg from "pg"`, which is installed in the image rather than on the host. So every gate
> command below is written as `node scripts/<tool>.mjs` — `ops-preflight.mjs`,
> `ops-backup-inventory.mjs` and `deploy-health.mjs` are Node-builtins-only and therefore actually
> run on the box. Anything needing `pg` runs in the container that has it:
> `docker compose run --rm --no-deps schema-verify node scripts/<tool>.mjs`. Lines that say
> `pnpm db:smoke` or `pnpm preview:reports` are **dev-box** actions, never NAS ones.

`scripts/ops-preflight.mjs` touches nothing: no migration, no write, no container
is created. It reads the repository, `.env`, `docker-compose.yml`, the backup
directory, the migration ledger and the external-result-link audit, and answers
one question — **is this box ready to deploy?** — as `READY`, `NOT_READY` or
`INSUFFICIENT_EVIDENCE` (exit 0 / 1 / 2).

It deliberately looks at the **newest** artifact only, because that is the one a
deploy is made against. Two other questions are not its job, and asking them of it
would make the gate disagree with itself:

```sh
node scripts/ops-backup-inventory.mjs   # every artifact that exists, what each sidecar
                                        # claims, which checksums were recomputed, which
                                        # restores were ever proved, which days are
                                        # missing from the retained span, and — under
                                        # `data classes:` — whether each class of clinic
                                        # data has any artifact at all
```

**What the `data classes:` block claims, and what it does not.** An artifact table
answers *what is in here*; it cannot answer *what is missing*, because a class with no
artifact contributes no row. That is not theoretical: the dump destination holds 1,280
database artifacts, every inventory of them has printed clean, and the uploaded patient
documents on the `uploads_data` volume — measured at 83 MB inside `care-api` on
2026-10-16 — are named by no backup job in this repository at all, so nothing here can
restore them. `docs/CARE_ERP_BACKUP_COVERAGE.md` §3 says the same thing from the code,
and the block agrees with it rather than inventing a second account.

Every class therefore gets an answer even when the answer is zero:

| Verdict | Means |
|---|---|
| `covered` | at least one artifact in the roots searched names this class |
| `not covered here` | nothing in the roots searched names it — which is **not** the same claim as "not covered anywhere" |
| `unknown` | no root could be read, so this says nothing about the backups, only about where the tool was run from |
| `not applicable` | the DICOM store, excluded from ERP disaster recovery by standing owner decision (I12 §2, re-confirmed 2026-10-16) — listed so it is visible, never counted as a gap, and never counted as covered by anything here |

Because the verdict is scoped to the roots actually searched — printed on the `searched:`
line — ask each destination in turn before concluding anything: the nightly job writes
`…/care-erp/db` and `…/care-erp/config` as siblings, so
`BACKUP_DIR=/volume1/backup/care-erp/config node scripts/ops-backup-inventory.mjs` is a
different question, with a different honest answer.

`scripts/ops-backup-inventory.mjs` is read-only in the same way and reaches **no
verdict** — it is an inventory, not a second gate. What it can tell you that a file
count cannot: four dumps from one night are one day of coverage, a `.meta` whose dump
is gone means retention deleted something it should not have, and a directory full of
perfect-looking artifacts can still contain no proven restore. Which datasets the
`pg_dump` in front of you does **not** contain is `docs/CARE_ERP_BACKUP_COVERAGE.md`.

Read the status words as what they are:

* **PASS** — the gate measured it and it is right.
* **FAIL** — the gate measured it and it is wrong. Fix before deploying.
* **UNKNOWN** — the gate could not tell, and refuses to guess. A critical UNKNOWN
  blocks `READY` on purpose: "no restore has ever been proven here" is not the
  same fact as "the restore works", and treating the two alike is how a clinic
  ends up with backups it cannot use.
* **NOT_APPLICABLE** — deliberately out of scope, and said in as many words rather
  than quietly passed. Three rows answer it: `backup.orthanc_images` because DICOM
  image backup is excluded from ERP disaster recovery by owner decision;
  `backup.dump_lineages` because the nightly DSM `-Fc` dump directories
  (`/volume1/docker/backups/postgres/{care,hope}`) do not exist on a laptop or in
  CI, and a missing directory must not block a deploy — a directory whose newest
  file is 0 bytes must, and that case is a FAIL, which blocks on its own; and
  `hope.route`, which is opt-in because a pre-launch peer's network is not this
  box's problem (§14a).

Some facts are not observable from a repository at all — whether the deployed
HOPE build refuses an event it cannot interpret, whether anyone has ever restored
a backup on this box, what the pre-deploy image IDs were. For those the gate reads
`ops-evidence.json`, a small file **you** write after doing the work:

```sh
node scripts/ops-preflight.mjs --record-restore   # after a real restore proof
node scripts/ops-preflight.mjs --help             # the file's shape
```

It is gitignored, and that is load-bearing: `deploy-synology.sh` runs
`git reset --hard origin/main`, which would delete a tracked evidence file on
every single deploy. Recorded evidence older than 90 days is UNKNOWN again.

Two environment caveats, both deliberate:

* Run it **on the NAS**, from `/volume1/docker/care-erp-github/care-on-synology1`.
  On a laptop there is no `/volume1`, no docker and usually no live `.env`, so the
  gate reports `INSUFFICIENT_EVIDENCE` rather than pretending. If only the
  committed template `deploy/synology/care.env` is present, every check that reads
  *values* says UNKNOWN — the template lists every key with example content, and
  "all 9 required variables present" read off an example file is the exact false
  green this gate exists to prevent.
* `deploy.metadata` asks the **checkout** what commit it is, by running
  `node scripts/build-identity.mjs` here, so it no longer depends on `deploy-synology.sh`
  Step 2 having written `GIT_COMMIT` into `.env`. What it can now say is stronger than
  "the variables are filled in": either this tree resolves its commit — in which case
  the image built from it will report that SHA whatever `.env` claims — or it cannot,
  which is a critical **FAIL**, because an image that cannot resolve its commit can
  only repeat a stamp it was handed. If `.env` declares a different SHA, the line says
  so and says the image will override it; that is drift in a file, not a defect.
* `deploy.project_identity` and `deploy.volume_identity` are the two checks a
  Container Manager deploy can break and a shell deploy cannot: they read the compose
  labels off the running `care-api`, list every compose project that claims this
  checkout's `docker-compose.yml`, and then verify that the patient database is on
  `care_main_db_data` and the uploads and object storage on `care-erp-github_*`.
  A second project reuses the external database while creating fresh **empty** upload
  volumes, so the clinic's bill scans and frozen key images read as deleted while every
  money row is intact. Both are critical: `UNKNOWN` blocks `READY` here on purpose,
  because "I could not read the mounts" is not the same fact as "the mounts are right".
  Override the expected names with `CARE_COMPOSE_PROJECT` / `CARE_DB_VOLUME` if a box
  ever legitimately differs — never by editing the constants.

### 1a-i. The four `host.*` rows — what this box will do to itself tonight

Every other row asks about the repository, the database or the stack. These four ask
about the machine, and they were written because of a measured outage:

```
2026-11-26  01:40:25  DSM rewrote its own /etc/VERSION
            01:49:12  the box booted
            01:52:17  dockerd answered
            02:20     the four ERP containers were still `exited`
            02:44 IST a person with a root shell raised them
```

The cause is printed by a tool nothing in this repository ran:

```
$ /usr/syno/bin/synoschedtask --get id=1
             Name: [DSM Auto Update]      State: [enabled]      Type: [weekly]
     Days of week: [Sun,Thr]              Run time: [1]:[30]
     Next Trigger: [2026-11-29 01:30]
          CmdArgv: ['/usr/syno/sbin/synoupgrade' '--autoupdate']
```

That trigger fires in the same window every deploy of this project has ever used.

| Row | What it reads | What makes it FAIL |
|---|---|---|
| `host.dsm_reboot_window` | `synoschedtask --get id=1…20` plus every `/etc/crontab` line | an **enabled** reboot-capable task (`synoupgrade`, `--autoupdate`, `reboot`, `shutdown`) or a crontab line that runs one directly. Package auto-update flags from `/etc/synoinfo.conf` are named on the same line |
| `host.night_tasks` | the same two schedulers, merged so a crontab line and its task block count once | a scheduled **image build** inside 00:00–06:00, or a root crontab job whose script is world-writable. Otherwise it enumerates: what fires at night, what runs all night as a probe, what deletes data, what exists but is disabled |
| `host.crash_cores` | a readdir + stat of the volume root — no `du`, no `find`, nothing under `/volume1/@docker` | any `*.core.gz` newer than `PREFLIGHT_CORE_MAX_AGE_DAYS` (30). A core is a process that died, not a log line |
| `host.data_root_census` | counts from `docker images/ps/volume ls` only. **`docker system df` is never run** — that walk is a measured stall cause here (2026-11-22: 69 dockerd threads in D; 2026-11-26: 854) | only its own measured ceilings: 20 dangling images, 10 rollback tags, 10 exited containers |

All four are **non-critical**: a laptop has no `/etc/crontab` and no `synoschedtask`, so
they answer UNKNOWN there and leave the verdict alone. `host.data_root_census` reads
UNKNOWN rather than reporting `0 images` when docker does not answer — the same lie that
let a watchdog print "healthy" for 45 dead minutes. The census is also useful at 21:00
with no deploy in mind, so the same code runs standalone:

```sh
node scripts/host-posture.mjs          # the census, as text
node scripts/host-posture.mjs --json   # machine-readable
```

**What the rows said on the box, measured 2026-11-26 evening.** They are FAIL/FAIL/FAIL/PASS
there, and each one is a decision for a person, not a repair this gate may make:

* **Item 1 — stop DSM rebooting on its own schedule.** DSM Control Panel → *Update &
  Restore* → set DSM updates to notify-only, and clear package auto-update for
  Container Manager (`enable_pkg_autoupdate_all=yes`, `pkg_autoupdate_all=yes` are both on).
  Re-read `synoschedtask --get id=1` afterwards and confirm `State: [disabled]`.
  **The backup tasks are separate entries — do not disable those by mistake.**
* **Item 3 — take `/volume1/@docker` out of DSM's indexing path.** `/volume1/@docker` is
  `drwx--x---` and `is_share=no`, so it is not a share to un-check; the walkers are
  package indexers on `/volume1` itself — measured running: `synoelasticd` (Synology
  Drive), `synofoto-thumbnail-provider` (Photos), `cloud-vmtouchd`. The evidence they are
  worth excluding is the crash set: 47 root-owned core dumps, 2.51 GiB, including
  `synocontentextr` on 15 Nov — the content extractor dying while reading this volume.
  Exclude the volume from Indexing/Photos/Drive in the DSM UI; that is a package screen,
  not a repository change.
* **Item 5 — name the night.** Nine Task Scheduler entries exist **disabled** (every
  SnapshotReplication and HyperBackup job among them), so a census built from enabled
  jobs alone would have hidden them; `/etc/crontab` writes a `synoschedtask --run id=N`
  line only for enabled tasks, which is why the tool probes ids 1–20 rather than trusting
  the crontab's list. Enabled in the band: the two nightly dumps (02:15 care, 02:45 hope,
  each with its own `find … -mtime +60 -delete` retention), a 03:25 Thursday security
  scan, and the telrad backup at 05:00. All-night probes: `container-watchdog.sh` and
  `recover-guard.sh` (*/5 min, root), `docker-daemon-probe.sh` (*/5 min, `abinash`) and
  `nas-io-monitor/probe.sh` (every 5 min 00:00–23:55). Two of those four were opened and
  read rather than assumed: `container-watchdog.sh` logs an *unhealthy* container and
  deliberately does not restart it, and `docker-daemon-probe.sh` only appends to a log.
* **Item 6 — the data root is a measurement, not a to-do.** It is smaller than it was:
  123 images / 20 dangling on 26 Nov morning, **82 / 2** by the evening, because
  `deploy-synology.sh`'s own post-build prune (#1460) went live. The cleanup that remains
  is `scripts/nas-prune-dangling.sh`, and it stays a human decision: it refuses to run
  while the ERP is unhealthy, never names a volume, and needs a verified backup in front
  of it. This row reports the census; it never prunes.
* **Item 4 — building images on the box is not fixed here, and pretending otherwise
  would be worse.** The measured association is direct: the 26 Nov 01:52 dockerd stall
  began during an image build, and `host.night_tasks` will now FAIL on a *scheduled*
  build so nobody adds one by accident. Removing the build itself is a change of
  architecture, not of configuration — the checkout would have to stop being the runtime
  directory, which needs an image source (a registry the NAS pulls from, or artifacts
  from CI) and credentials only the owner can create. Scope, in the order it has to
  happen: (a) choose and create the registry, (b) publish `api`/`web`/`schema-verify`
  images to it from CI, (c) a deploy becomes `git fetch` + `docker pull` +
  `compose up -d`, which also deletes the prune problem above. Every step needs a
  decision and a secret from a person; nothing in this repository can make either.
* **One finding that is neither a row nor a decision.** `/etc/crontab` runs
  `/volume1/docker/care-studio/nightly-backup.sh` as **root at 02:00**, and that file is
  `-rwxrwxrwx` owned by `abinash`. Anyone with a shell on the NAS therefore owns the
  02:00 root job, and the script itself does `rsync --delete` and copies a `.env` into
  its destination. `host.night_tasks` FAILs on exactly this shape (root job + world-writable
  script); the fix is `chmod 750` and a second look at where that `.env` lands.

## 1. Standard deploy (automated)
The repo ships `deploy-synology.sh`, which does exactly:
```sh
git fetch origin main
git checkout main
git reset --hard origin/main   # deploy tracks main (default branch)
export GIT_COMMIT=... GIT_BRANCH=... GIT_TAG=... BUILD_DATE=...   # version stamping
node scripts/bump-build.cjs                                  # ERP_VERSION / BUILD_NUMBER
sudo docker compose down --remove-orphans
sudo docker compose up -d --build
```
Run it:
```sh
./deploy-synology.sh
```

> **There is one deployment script, and it is this one.** `SOP/RECOVERY/01_INFRASTRUCTURE/deploy-synology.sh`,
> `SOP/RECOVERY/16_RUNBOOKS/deploy-synology.sh`, `SOP/RECOVERY/03_DOCKER/docker-compose.yml` and
> `SOP/RECOVERY/03_DOCKER/Dockerfile` used to hold older copies of the same four files while the
> binder's index called all four "Active". They are retired pointer files now, and running them does
> nothing but print where the live file is. `node scripts/ops-preflight.mjs` fails on any un-retired copy
> (`deploy.config_single_source`), so this cannot quietly come back.

> **If GitHub is unreachable** — a deploy is not the recovery path, but if you must bring the stack
> up from the checkout you already have, do not substitute an old copy of the script. From the
> repository root, with the tree you want to run already present:
> ```sh
> sudo docker compose up -d --build
> node scripts/deploy-health.mjs --wait --host-port "${HOST_PORT:-8888}"
> ```
> That is Step 3 of the script and nothing else: no `git reset`, no `.env` rewriting, no build-number
> bump. Running the previous commit is an acceptable outcome; running an unverified one is not.

> **Why main:** Agent/PR work merges to GitHub `main`. The former deploy branch
> `feature/website-login-redirection` no longer exists on the remote. If the NAS
> script still fetched that name, deploy failed or reset to a stale local ref —
> clinic CARE looked unchanged while `main` kept advancing.

## 2. What happens on `up` (do not intervene mid-sequence)
```
care-db → healthy
  → care-db-patch-v2  applies migrations (Drizzle journal order, then migrations/*.sql
                      alphabetical), records schema_deploy_state, exits 0
     → care-schema-verify  confirms schema matches; exits 0 (blocks on a missing
                           table/column, a broken source, or a wrong DB identity)
        → care-api  starts, healthcheck GET /health
           → care-web  nginx starts, healthcheck GET /nginx-health
```
`care-api` will **not** start unless `care-db-patch-v2` and `care-schema-verify` both exit 0 — a schema mismatch cannot silently serve traffic.

## 3. Post-deploy verification (required)

The ERP is published on the host as `${HOST_PORT:-8888}:80`. **Nothing publishes
8080 on the host** — 8080 exists only inside `care-api`, where its own healthcheck
calls it. A command that curls `localhost:8080` from the NAS host cannot work; §10
records what happened the last time a script did exactly that.

```sh
docker ps --format '{{.Names}}\t{{.Status}}'         # all healthy / patch+verify Exited(0)
node scripts/deploy-health.mjs --host-port 8888      # the same gate the deploy uses
curl -fsS http://localhost:8888/api/healthz          # liveness
curl -fsS http://localhost:8888/api/health/schema    # schema-verify actually passed
curl -fsS http://localhost:8888/api/system/version   # deployed version/commit
node scripts/verify-deployed-identity.mjs --expected "$(git rev-parse HEAD)"   # the running API IS this commit
docker compose run --rm --no-deps schema-verify node scripts/verify-deployment.mjs   # full stack health
```

`scripts/verify-deployed-identity.mjs` is the step that used to be a human reading a
SHA off a page. It asks the deployed API what it is (`/health`, cross-checked against
`/api/health`) and compares that with the commit the deploy intended, and it has three
answers: exit **0 PASS** only when the running image resolved its own commit from Git
metadata and that commit is the expected one; **1 FAIL** when it is a different commit,
which means the containers are not running the code you deployed; **2 UNKNOWN** when the
API is unreachable, says nothing commit-shaped, or reports a stamp it was *handed*
rather than one it resolved (`identitySource=build-arg-declared`). UNKNOWN is not a pass
and never means "deployed correctly" — an unverifiable deploy is an unverified one.

`scripts/deploy-health.mjs` is the authoritative one: it checks the container states
and the three endpoints above, prints each answer it got, and exits non-zero if any
of them is wrong. Note that an unknown path on `care-web` returns the SPA's
`index.html` with status **200**, so "curl succeeded" is not evidence on its own —
the gate checks the response body, which is why it exists.

Expected: verifier prints "✓ No deployment-blocking failures." External services you haven't configured show **SKIPPED — NOT CONFIGURED** (not a failure).

Then the owner smoke: log in → Operational Health → `/radiology/usg-demo` (see `CARE_ERP_MASTER_HANDOVER.md` §Owner checklist).

## 4. First-ever install (empty database)
Same as above. The migration path is proven to bootstrap a completely empty DB end-to-end (`pnpm db:smoke` → 23/23). The first admin user is auto-seeded (default PIN `1234` for the bootstrap email); change it immediately, then ensure `BOOTSTRAP_ADMIN_FORCE` is `false`/unset.

## 5. Emergency / manual migration (rarely needed)
The automatic `care-db-patch-v2` handles all normal migrations. Only if debugging:
```sh
docker compose --profile manual run --rm care-migrate      # Drizzle TS migrator (db-deploy.ts)
```
One-off owner-reviewed data scripts run in the same container, e.g.:
```sh
docker compose run --rm care-migrate pnpm --filter @workspace/db run phase-f:assess
```

## 6. Rollback
Migrations are **forward-only** — there is no automatic data rollback. To roll back the application:
1. Identify the previous good commit/tag (`/api/system/version` history, or `git log`).
2. `git reset --hard <previous-commit>` on `main`, then `docker compose up -d --build`.
3. The schema stays forward (idempotent, additive) — an older app image runs fine against the newer schema because migrations only ADD. If a specific migration must be neutralised, **remove its `migrations/*.sql` file** (removing a file never touches the DB) and write a compensating additive migration; never edit an already-applied migration.
4. For data corruption, restore from backup — see `CARE_ERP_RECOVERY_GUIDE.md`.

## 6b. The money self-consistency gate — what green means, and what it does not cover

`node scripts/financial-integrity.mjs` asks the live database whether its own money rows
agree with each other. It is read-only in the enforced sense, not the promised one: every
statement is a `SELECT`, the session opens with `default_transaction_read_only = on` so
PostgreSQL refuses any write before it reaches a table, and `statement_timeout = 20s`
cancels a slow query rather than letting it hold a snapshot over the Bill Desk. It prints
counts and numeric row ids — a bill id, a payment id — and has no way to put a patient
name, an MRN or a bill number into its result, because the projection is fixed in code
(`wrapCountAndIds`) and a test asserts it.

**16 gate invariants**, all measured **zero violations on the live clinic on 2026-10-15**
(8,370 bills, 9,207 payments, 11,588 vouchers, 51 clinic closures, 255 staff closes):
a bill's `total_amount` equals `subtotal − discount + tax`; `balance_amount` equals
`max(0, total − paid − refund)` for a bill that is not cancelled; `paid_amount` equals the
sum of the payment rows the ledger actually counts; no money column is negative; a discount
never exceeds its subtotal; a refund never exceeds what was collected; one bill number per
book; every payment belongs to a bill that exists; a voucher's two sides are different
accounts with a positive amount and both resolve in the chart of accounts; and the same
three identities for the day-close buckets, the variance, and the note count where notes
were taken.

**Seven advisory findings are reported and never block a deploy.** That split is measured,
not decided by taste. `bills.bill_number_repeats_across_books` is 140 — bill numbers are
unique *per book* (`unique(ledger_id, bill_number)`), so all 140 are correct invoices, and
this is precisely the false positive `workspace/accounting-audit/accounting-data-audit.sql`
DQC-01 has been printing. `orders.total_vs_active_lines` is 52,
`user_day_closures.perfect_count_never_taken` is 240 of 255, and
`bills.cancelled_with_money_collected` is 1. A gate that is permanently red is not a
control, it is the reason the next real red gets walked past, so these are listed for the
owner with their row ids and left out of the verdict.

The 240 figure is the one worth reading twice: the staff self-close form pre-fills the
counted cash from the system's own expected totals, so a drawer row saying *balanced,
variance 0.00, no note count recorded* cannot tell a counted drawer from an uncounted one.
Nothing in the stored data distinguishes them, which is why it is a process decision rather
than a data defect — and why it is advisory here instead of a green tick that implies the
cash was verified.

Two shapes are deliberately not repeated from the older tooling. `paid_amount` is compared
with the **sanctioned exclusion list** (`superseded, void, failed, reversed, cancelled,
refund_failed` — `routes/reports.ts:239`, `lib/financialIntegrity.ts:18-25`), because
superseding a double-post decrements the bill and posts a reversal *voucher* without
inserting a compensating payment row (`routes/accounting.ts:1217-1253`); summing all rows
the way `routes/books-sanity.ts:84-94` does disagrees with correct data the first time that
happens. And bill-number uniqueness is scoped to the book, as above.

At the deploy gate these two checks are `financial.money_identity` and
`financial.day_close_identity`, both `critical`: a violation is `NOT_READY` (exit 1), and a
database that could not be reached is `UNKNOWN` → `INSUFFICIENT_EVIDENCE` (exit 2), never a
pass. Run the tool directly to see every row id:

```bash
node scripts/financial-integrity.mjs --advisory
node scripts/financial-integrity.mjs --surface=money --json=output/financial-integrity.json
```

Exit codes: `0` every gate passed · `1` a gate is violated · `2` no `DATABASE_URL` ·
`3` a gate could not be evaluated. `3` is not a smaller number than `1` — it is the answer
"we do not know", and the gate holds it as `UNKNOWN` for that reason.

**What this does not check.** It cannot see a payment recorded against the right bill but
the wrong patient, because the schema does not constrain that; it cannot tell whether an
amount is clinically or commercially correct; it does not reconcile against a bank
statement, a gateway settlement file or Tally; and it reads no PHI. It answers one question
— do the clinic's own money rows add up to each other — and it now answers it with numbers
rather than with a status line nobody could run.

## 7. Safety guards you will see in logs (all good signs)
- **DB target printout** — host/port/db/user printed before any mutation (catches a wrong-`.env`).
- **DB identity check** — `system_database_identity` stamped `app_name=care-erp`; a mismatch **fails loudly** rather than migrating the wrong database.
- **Migration lock** — `schema_migration_lock` prevents two migration runs racing; auto-expires after 10 min if a run crashed.
- **Pre-build daemon probe** — before anything heavy, `deploy.sh` asks the engine one cheap
  question and times it, printing `Docker engine answered 'docker ps' in 30 ms`. The threshold
  is measured, not guessed: 1,034 five-minute samples from the read-only IO sampler on this box
  (`/volume1/docker/nas-io-monitor/nas-samples.csv`, 18 Nov 09:18 → 22 Nov 01:36 IST), which
  times the *same* call the same way (`timeout 25 docker ps -q`). 1,009 of those samples are
  calm and 959 of them answered within 330 ms (p50 30 ms, p90 59 ms); the worst calm reading
  in the whole log is 4,429 ms (21 Nov 18:40:15). The other 25 are storms at 5,180–87,119 ms,
  and in two of them the call did not return inside its own sample at all — 4,700,679 ms and
  3,673,900 ms recorded, 78 and 61 minutes of a daemon that was not answering, both rows from
  before the sampler itself was bounded. So nothing in three and a half days landed between
  4,429 ms and 5,180 ms: over `DEPLOY_DAEMON_MAX_MS` (5000), or no answer within
  `DEPLOY_DAEMON_PROBE_SECONDS` (25), the deploy **stops before the build** — because that is
  the 2026-11-18 failure: an image build started on an engine already this slow, dockerd
  stopped serving, and every container on the NAS went down with it. `MemAvailable` under
  `DEPLOY_DAEMON_MEM_WARN_MB` (2000) is printed and deliberately **never** enforced: on 21 Nov
  it sat at 1,546–1,982 MB across 63 samples (about 5.6 h, in five runs spread over the day) and
  the daemon still answered inside the latency ceiling in 54 of them — the 9 that did not were
  storm minutes this arm would refuse on latency anyway. A refusal on memory alone would have
  stopped real deploys for an evening and taught the operator to reach for the override.

## 8. When NOT to deploy
- A migration-order preflight fails: `node scripts/check-migration-order.cjs` → fix first.
- `pnpm db:smoke` fails against a scratch DB → the clean boot is broken; do not ship.
- Disk `<10%` free on the NAS → free space first (deploys write build layers).
- The Docker engine answers `docker ps` slowly or not at all → `deploy.sh` now refuses on its
  own (§7). Waiting costs a phone call; building into a wedged daemon cost the clinic its whole
  stack on 2026-11-18. If you have looked at the box and decided the engine is fine,
  `DEPLOY_SKIP_DAEMON_GATE=1 ./deploy.sh` is the override, and the log says it was used.

## 9. Deployment-readiness checklist (10 checks, with the command and what counts as evidence)

Audited 2026-10-12 against `main` = `cd752a43`; re-checked 2026-10-13 against
`main` = `8ca20cf9` (#950, #951, #952, #954, #955, #957, #958 merged — #958 is
docs-only). Nothing here was run
against the clinic: it needs the NAS, and a deploy is the owner's decision. Each row
says **LOCAL** (measured in this repo) or **NAS** (must be run on the box). Row 9's
probe changed after #952 — it is `node scripts/deploy-health.mjs`, not port 8080.

| # | Check | Command | Evidence that it passed | Where |
|---|---|---|---|---|
| 1 | A backup exists, and it is proven to restore | `bash scripts/synology-nas-backup.sh` then `bash scripts/verify-backup-restore.sh /volume1/backups/caredeoghar` (§"2. Verifying a backup restores" of `CARE_ERP_BACKUP_RESTORE.md`) | the verifier exits 0: it restored the real artifact into a throwaway container with `ON_ERROR_STOP=1`, and its printed `patients`/`bills`/`payments`/`vouchers`/`patient_reports` counts are non-zero. Completeness is the other half and needs the census: the job brackets each core table (`rows`/`min id`/`max id`/`sum id`, before and after the dump) into the `.meta`, the verifier prints `census: N table(s) bracketed at dump time` for the artifact it is holding, and `restore.evidence` holds a proof of a census-free artifact at `UNKNOWN` — it restored, that is all it can say | NAS |
| 2 | Migrations this deploy will run | `git log --name-only --diff-filter=A <last-deploy>..origin/main -- migrations/*.sql` | every added file is reviewed; `deploy-synology.sh` prints the commit it reset to, and `<last-deploy>` is that SHA | NAS |
| 3 | Migration order and idempotency | `node scripts/check-migration-order.cjs` | `✓ No ordering violations` — **LOCAL: re-ran at `8ca20cf9`, 189 files, clean.** Re-application is refused by `schema_migrations_log(name, kind, sha256)` (`docker/db-patch-entrypoint.sh:223,347`), so an edited file cannot silently re-run | LOCAL + NAS |
| 4 | What actually mutated the schema | `docker logs care-db-patch-v2 --tail 60` and `docker inspect --format '{{.State.ExitCode}}' care-db-patch-v2` | `Exited (0)`, and the log names each file applied. `care-api` will not start unless patch **and** `care-schema-verify` both exit 0 (`depends_on: … service_completed_successfully`) | NAS |
| 5 | Container image versions match the code | `docker inspect --format '{{.Config.Image}} {{index .Config.Labels "com.caredeoghar.git-commit"}} {{index .Config.Labels "com.caredeoghar.build"}}' care-api care-web` then `curl -fsS http://localhost:8888/api/system/version` | the label's commit equals the SHA `deploy-synology.sh` printed, and the endpoint reports the same. `db` = `postgres:16-alpine`, `redis` = `redis:7-alpine` — the only pinned images; app images are built, so the label is the only identity they have | NAS |
| 6 | Env vars the app needs are present | `docker compose config --quiet` (fails on an unset required var) then `node scripts/check-env-secrets.mjs --file .env` | `SESSION_SECRET` uses `${SESSION_SECRET:?…}` so compose cannot start without it; the secret-strength gate runs inside `deploy-synology.sh` and must print `Guarded secrets acceptable`. Degrade-silently set: `ORTHANC_URL`, `ORTHANC_INTERNAL_URL`, `ORTHANC_USERNAME/PASSWORD`, `ENABLE_SCHEDULERS` | LOCAL + NAS |
| 7 | Uploads and objects survive | `docker volume ls \| grep -E "db_data\|object_storage\|uploads_data"` and `docker volume inspect care_main_db_data` | `object_storage` → `/app/data/object-storage`, `uploads_data` → `/app/data/uploads`, and the worklist bind mounts of `/volume1/docker/care-pacs/orthanc/worklists`. **`db_data` is `external: true, name: care_main_db_data` — the real patient database.** `deploy-synology.sh` runs `down --remove-orphans` with no `-v`, so volumes are not touched; never add `-v`, and never `docker volume prune` on this box | NAS |
| 8 | Orthanc is reachable from the API | the `node`-based `/system` probe in `CARE_ERP_PREDEPLOYMENT_GATE.md` §C — **not** `wget`, which `care-api` does not ship | JSON with the Orthanc version. `care-pacs` is a **different compose project on its own bridge network**, so `care-orthanc` does not resolve from `care-api` unless they share one — that is why `ORTHANC_CHANGES_POLLER` exists and must be `false` when `care-erp-sync` runs (see the comment block at `docker-compose.yml` api env) | NAS |
| 9 | The app is actually serving | `docker inspect --format '{{.State.Health.Status}}' care-api care-web` then `curl -fsS http://localhost:8888/api/health/schema` | `healthy` for both, and the schema probe returns `"ok":true`. Reach it on **8888** — see §10 for why the script's own probe cannot work | NAS |
| 10 | No patient data deleted or altered by the deploy | `grep -lnE "^\s*(DELETE\|TRUNCATE\|DROP TABLE\|DROP SCHEMA)" migrations/*.sql` | **LOCAL at `8ca20cf9`: three files match, all long-applied and none touches patient records** — `zzzz_ct_knowledge_packs.sql` / `zzzz_xr_knowledge_packs.sql` re-seed non-system configuration packs, and `add_report_image_panel_r13.sql:38` de-duplicates image references *only for drafts that are not finalized*, keeping the earliest row so a signed report's image set is never rewritten. The script itself only does `git reset --hard` (repo files; data lives in named volumes) and `compose down`/`up` | LOCAL + NAS |

## 10. The deploy gate, before and after PR #952

Both defects below made a failed deploy look like a successful one. **#952 fixed
them and is merged** (`0203b826`); this section is kept because the failure modes
are what the new gate is guarding, and because one item in it is still open.

1. **Its health gate could never pass** (fixed). Step 5 used to wait on
   `http://localhost:8080/api/health/schema`, but **no service publishes port 8080 on
   the host** — `grep -n ':8080' docker-compose.yml` returns only the API's own
   in-container healthcheck (`CMD curl -fsS http://localhost:8080/health`), while the
   ERP is published as `${HOST_PORT:-8888}:80`. The loop always exhausted its 90
   seconds and fell through, and the script still printed `✓ DEPLOYMENT COMPLETE`.
   It now reads `HOST_PORT` from `.env` (`deploy-synology.sh:187-196`, guarding the
   `${HOST_PORT:-8888}` compose default and rejecting a non-numeric value) and hands
   the number to `node scripts/deploy-health.mjs --wait --timeout-seconds
   "$DEPLOY_TIMEOUT" --host-port "$HOST_PORT"` (`deploy-synology.sh:254`). If that
   exits non-zero the script `fail`s — `Deployment NOT verified. Do not use the ERP
   until the check above passes.` The banner is printed only after it passes.
2. **Both wait loops reported success on timeout** (fixed). Step 4 (migrations)
   treated a missing `care-db-patch-v2` as `missing 0` and, after 120 s, continued;
   step 5 did the same after 90 s. A timeout is now a failure in both loops
   (`deploy-synology.sh:230-235`: `Migrations did not complete within ${MIGRATION_TIMEOUT}s.
   Nothing was verified`), and `DEPLOY_HEALTH_TIMEOUT_SECONDS` /
   `MIGRATION_TIMEOUT_SECONDS` override the 300 s / 240 s defaults.
3. **Still open: the script takes no backup.** `deploy-synology.sh` runs
   `git reset --hard` and `docker compose down --remove-orphans` before anything is
   saved, although `scripts/synology-nas-backup.sh` exists and is fast (it dumps
   straight out of the `care-db` container with `pg_dump`, so it does not need
   `care-api` up). §12 step 3 is where the backup belongs; it is a human step until
   the owner decides the script should do it. Do not add `-v` to the `down`, and never
   run `docker volume prune` on this box — `db_data` is `external: true, name:
   care_main_db_data`, the real patient database.
4. Also note the older `scripts/synology-backup.sh` still downloads from
   `https://caredeoghar.replit.app`, a host the clinic no longer uses — do not schedule
   it; use `scripts/synology-nas-backup.sh`.

## 11. Rollback, in the order that actually works

Migrations are forward-only (§6). Because the app image is built rather than pulled,
`docker compose up -d --build` after `git reset --hard <previous-sha>` replaces the
`:latest` tag — so record the image IDs **before** deploying
(`docker inspect --format '{{.Image}}' care-api care-web > /volume1/docker/backups/images-<date>.txt`)
if a true image rollback is ever wanted without a rebuild. Schema columns added by a
migration are inert to an older app, which is why §6's "remove the file, write a
compensating additive migration" is safe; `DROP`-style neutralisation is not.

## 12. The exact production deployment sequence

Twelve steps, in order, for the Synology box. Every command, path, port and service
name below is taken from this repository at `8ca20cf9` — `deploy-synology.sh`,
`docker-compose.yml` and the `scripts/` directory — not from memory. **Nothing in this
section has been executed against the clinic**, because that is a deploy, and a deploy
is the owner's decision. The print-and-tick form of these steps, with the open-items
register, is `docs/operations/CARE_PRODUCTION_READINESS_CHECKLIST.md`.

Before step 1, run `CARE_ERP_PREDEPLOYMENT_GATE.md` Part 1 — the four areas: database, backup,
PACS, HOPE — and record its Part 2, which states which outstanding P0/P1 item blocks which
kind of deploy. Steps 3, 4 and 10 below are the same three procedures; the gate is the
short form you can tick on the box.

The directory is the one `deploy-synology.sh` documents in its own header:

```sh
cd /volume1/docker/care-erp-github/care-on-synology1
```

| # | Step | Command | Stop the deploy if |
|---|---|---|---|
| 1 | Pre-deployment checks | `node scripts/ops-preflight.mjs` (all 32 checks; the four below are the ones a deploy most often fails on. One of the 32, `hope.route`, answers NOT_APPLICABLE unless you set `PREFLIGHT_CHECK_HOPE_ROUTE=1` — see §14a for why a pre-launch peer's network is opt-in) · `df -h /volume1` · `docker compose config --quiet` · `node scripts/check-migration-order.cjs` · `node scripts/check-env-secrets.mjs --file .env` · `node scripts/financial-integrity.mjs` | the preflight says `NOT_READY`, disk is under 10 % free, compose cannot interpolate its own variables, the migration order gate reports a violation, a guarded secret is weak, or a money invariant disagrees with its own rows (`financial.money_identity`, `financial.day_close_identity` — see §6b). `INSUFFICIENT_EVIDENCE` is not a green light either — it means a critical check could not be run, most often the restore proof or a money check with no reachable database |
| 2 | Git revision verification | `git fetch origin main` · `git rev-parse origin/main` · `git log --name-only --diff-filter=A $(cat .git-deployed 2>/dev/null \|\| echo HEAD)..origin/main -- migrations/*.sql lib/db/drizzle/` | the SHA you are about to deploy is not the one you reviewed, or a new SQL file appeared that nobody read. Record the SHA: `echo "<sha>" > .git-deployed` after step 9 passes |
| 3 | Database backup, then prove it restores | `bash scripts/synology-nas-backup.sh` · `bash scripts/verify-backup-restore.sh /volume1/backups/caredeoghar` | either exits non-zero. `verify-backup-restore.sh` restores the real artifact into a **throwaway** container with `ON_ERROR_STOP=1`, refuses a dump that is not schema-complete, and fails if `patients` or `bills` landed empty — that is the only evidence that counts, because `deploy-synology.sh` takes **no** backup itself (§10.3) and the next step resets the working tree and recreates every container. If the artifact is encrypted, pass the passphrase through the environment — never on the command line. Full procedure, including the before/after proof that production was not touched: `docs/CARE_ERP_CLINIC_READINESS_CHECKS.md` §B |
| 4 | Historical migration-ledger audit | `docker compose run --rm --no-deps schema-verify node scripts/audit-migration-ledger.mjs --json=output/ledger-audit-$(date +%F).json` | it prints any `RECORDED_BUT_ABSENT`, `CRITICAL_TABLE_MISSING` or `CRITICAL_COLUMN_MISSING`. This is the step that finds a migration the ledger recorded as applied but Postgres never finished — the condition #955 prevents but cannot undo. It is read-only by construction (`default_transaction_read_only=on`, `SELECT`/`SHOW` only). See `docs/MIGRATION_LEDGER_AUDIT.md`, and `docs/CARE_ERP_CLINIC_READINESS_CHECKS.md` §A for the target-verification pre-flight and how to read each finding |
| 5 | Record what to go back to, then rebuild | `node scripts/ops-preflight.mjs --record-rollback --auto` · `bash deploy-synology.sh` | the record refuses to write (it prints what it could not read and writes **nothing**, because a rollback record with a guessed image ID reads as complete and points at an image that does not exist), or the script exits non-zero. `--auto` takes `previous_commit` from this checkout's HEAD and `api_image`/`web_image`/`db_image` from the containers that are running now — afterwards they are gone. The script does `git reset --hard origin/main` → `docker compose down --remove-orphans` → `sudo GIT_COMMIT=… docker compose up -d --build`, forwarding the version stamps explicitly because `sudo` resets the environment (§11 explains why the image IDs matter) |
| 6 | Migration execution | `docker inspect --format='{{.State.Status}} {{.State.ExitCode}}' care-db-patch-v2` · `docker logs care-db-patch-v2 --tail 60` | it is anything other than `exited 0`. Since #955 a Drizzle file that raises an unexpected error **fails the container** instead of being recorded and skipped forever; the log names the file and the statement. `deploy-synology.sh` already waits for this and fails on timeout (§10.2), so this step is the human double-check, not the only check |
| 7 | Schema verification | `docker inspect --format='{{.State.Status}} {{.State.ExitCode}}' care-schema-verify` · `sed -n '1,40p' STARTUP_SCHEMA_VERIFICATION.md` | it did not exit 0. Note the limits: `SCHEMA_REPAIR` defaults to `false` and `SCHEMA_VERIFY_STRICT` to `false`, so drift is *reported* not blocked, and this container checks the columns the migration files declare — which is exactly the check that **passed** on a half-migrated database before #955. Step 4 is the audit that closes that gap; one is not a substitute for the other |
| 8 | Container startup | `docker ps --format '{{.Names}}\t{{.Status}}'` | `care-db`, `care-api`, `care-web`, `care-redis` are not `healthy`/`Up`, or `care-db-patch-v2`/`care-schema-verify` are still running. `care-api` cannot start unless both exited 0 (`depends_on: … service_completed_successfully`), so an API that is restarting while the others are fine means the schema, not the app |
| 9 | Health verification | `node scripts/deploy-health.mjs --host-port "${HOST_PORT:-8888}"` · `node scripts/verify-deployed-identity.mjs --expected "$(git rev-parse HEAD)"` · `curl -fsS "http://localhost:${HOST_PORT:-8888}/api/system/version"` | the gate exits non-zero, or the identity check exits **1** (the containers are running a different commit than the one you deployed — the deploy has *not* happened, whatever the page looks like) or **2** (the running image cannot resolve its own commit, so nothing has been proven). It probes `/nginx-health`, `/api/healthz` and `/api/health/schema` and checks the **bodies**, because an unknown path on `care-web` answers `index.html` with status 200 — a bare successful curl proves nothing |
| 10 | PACS connectivity | the `node`-based `/system` probe in `CARE_ERP_PREDEPLOYMENT_GATE.md` §C (**`care-api` has no `wget`**) · `curl -fsS http://127.0.0.1:3010/care/build-info.json` · `node scripts/deploy-health.mjs --host-port "${HOST_PORT:-8888}"` | Orthanc does not answer from inside the API container. `ORTHANC_INTERNAL_URL` defaults to `http://care-orthanc:8042` (`docker-compose.yml:336`), but **`care-pacs` is a different compose project on its own bridge network (`care-pacs-net`)**, so that name only resolves if the two projects share a network — the reason `ORTHANC_CHANGES_POLLER` exists and must be `false` when `care-erp-sync` runs. Measured on the clinic box 2026-10-13: `care-orthanc` does **not** resolve from `care-api`, and the live `ORTHANC_INTERNAL_URL` is the interface address `http://172.16.1.139:8042`, which answered HTTP 200 in 50–67 ms — so this leg works through an address, not through Docker DNS, and it will break silently if that interface is renumbered. The viewer's own address comes from `OHIF_URL` in the deployed environment (it may be `/ohif`, relative to the ERP origin); **there is no `OHIF_PUBLIC_BASE_URL` in compose** — that name appears only as a commented example in `.env.example`. A PACS failure does not stop reports: the frozen-image path prints a reference image with the PACS down, which `pacsImagePicker.request.test.ts` pins. Full read-only check sequence: `CARE_ERP_CLINIC_READINESS_CHECKS.md` §C |
| 11 | Clinical reporting smoke | in the browser at `http://172.16.1.139:${HOST_PORT:-8888}`: open a worklist row → one Quick Select finding → save → reopen → Print → Download PDF → durable PDF | any step differs from the same report before the deploy. What has to be true: the UHID is the patient's own code and never a numeric FK; the accession prints **only** where the server can prove it belongs to that patient (#954); attached images keep their order; a caption prints with the radiologist's own capitalisation and an absent caption prints no blank band. `pnpm preview:reports` renders the same chain locally with no server and no database — use it before you blame the NAS |
| 12 | Rollback | `git reset --hard <previous-sha>` · `docker compose up -d --build` · re-run steps 8–9 | see §11: migrations are **forward-only**, so rollback means the older app runs against the newer schema (safe, because migrations only ADD) or the image IDs from step 5 are used to retag. Never edit or delete a ledger row to make a finding disappear, and never re-run a destructive migration file; if data is implicated, `bash scripts/synology-restore.sh <artifact>` into a scratch container first and confirm, then restore for real |

**Steps 3 and 4 are not optional and not interchangeable.** Step 3 is the only thing
that makes step 12 possible; step 4 is the only thing that can tell you the database you
are about to migrate is not the database the ledger thinks you have.

Two things this sequence deliberately does not do: it does not rotate any credential
(`deploy/synology/care.env` and `hope.env` are reported in §13 and left alone by owner
decision), and it does not touch Git history.

## 12a. The same deploy from Container Manager (how the clinic actually deploys)

`deploy-synology.sh` is not the only supported path — DSM's Container Manager can build
and start the same project, and on this box it is the one in use. It is safe **only** in
the order below, because the two things the shell script does automatically — advance the
checkout to `origin/main`, and refresh the version stamps in `.env` — are exactly the two
things Container Manager cannot do. Everything here runs against the **existing** project
`care-erp-github`; nothing creates a second one, and that is the point of steps 1 and 6.

| # | Step | Where | Stop if |
|---|---|---|---|
| 1 | Identity of what is live now | `node scripts/ops-preflight.mjs` | `deploy.project_identity` or `deploy.volume_identity` is **FAIL** or **UNKNOWN**. The project name a Container Manager task uses comes from the task, not the folder, so this is the only place it can be checked; a second project on the same compose file reuses the patient database and creates fresh empty upload volumes |
| 2 | Backup + restore proof, ledger audit | §12 steps 3 and 4 | either fails. Container Manager takes no backup and runs no audit |
| 3 | Advance the checkout | `git fetch origin main` · `git rev-parse origin/main` · `git checkout main` · `git reset --hard origin/main` in `/volume1/docker/care-erp-github/care-on-synology1` | the SHA shown is not the one reviewed. `git status --porcelain` must be empty — a dirty checkout means the build will ship local edits nobody reviewed |
| 4 | Record the rollback target | `node scripts/ops-preflight.mjs --record-rollback --auto` | it writes nothing and prints what it could not read. Do this **before** the rebuild; afterwards the old image IDs no longer exist |
| 5 | Check the commit this checkout will claim | `node scripts/build-identity.mjs --git-dir .git --print` | `identitySource` is not `build-context-git`, or `staleStampDetected` is `true` and you expected `.env` to be current. The image resolves its own SHA from `.git/HEAD` and `.git/refs`, so a `.env` left behind by the last `deploy-synology.sh` run can no longer be mistaken for the build identity |
| 6 | Build and deploy the **existing** project | Container Manager → **Project** → `care-erp-github` → **Build** (or the project's update action). Do not use "Create Project", and do not re-deploy from the compose-file wizard under a new name | the UI offers a different project name, or the volumes it lists are not `care_main_db_data` / `care-erp-github_uploads_data` / `care-erp-github_object_storage`. A redownloaded-or-recreated project is how the clinic's uploaded bill scans disappear while the accounting data stays perfect |
| 7 | Migrations + schema verification | §12 steps 6 and 7 (`care-db-patch-v2` and `care-schema-verify` must both be `exited 0`) | anything else. Container Manager's "started" status says nothing about the two one-shot containers the API waits on |
| 8 | Prove what is actually running | `node scripts/deploy-health.mjs --host-port "${HOST_PORT:-8888}"` · `node scripts/verify-deployed-identity.mjs --expected <sha from step 3>` | the identity check exits **1**: the containers are a different commit than the deploy intended. Exit **2** means the image cannot name its own commit, so nothing is proven — re-run step 5 and rebuild |
| 9 | Clinical smoke + record | §12 steps 11 and 12's `echo "<sha>" > .git-deployed` | the report differs from the same report before the deploy |

Step 5 asks the **host** what commit it is on, which is not the same question as what the
**image** will claim — the difference is one file, `.dockerignore`, and whether the image
can still resolve a SHA after the ignore rules are applied to it. That is proved by
building, not by reading, and `node scripts/docker-build-identity.mjs` (§12b) is what does
it: it builds a disposable image from this repository as the context, so the same ignore
rules the api image gets are the ones under test, and then asks the real resolver the same
question four ways.

Rollback from Container Manager is the same §11 procedure with the same constraint: the
images are built, not pulled, so retagging the IDs recorded in step 4 is the only way back
without a rebuild, and migrations are forward-only. `docker compose down -v`,
`docker volume prune`, and deleting the project to "start again" are not rollback — they
delete the patient database and the upload volumes with it.


## 12b. Proving the build-identity claim with a real build

Step 5 above asks the **host** what commit it is on. That is not the same question as
"what will the **image** say", and the difference is one file: `.dockerignore`. The image
can only resolve a commit if `.git/HEAD` and `.git/refs` survive into the build context,
and whether they do is a property of a Docker version's ignore-file semantics, not of the
text of the file. So it is checked by building:

| Command | What it proves | Cost |
|---|---|---|
| `node scripts/docker-build-identity.mjs --tier context` | a real `docker build` over this repository's context, in which the production `scripts/build-identity.mjs` resolves this checkout's SHA — and then loses it when the refs or HEAD are hidden | one `node:22-bookworm-slim` pull plus a context copy; seconds |
| `node scripts/docker-build-identity.mjs --tier real` | the **production Dockerfile's** `api-build` stage does the same with a deliberately false `GIT_COMMIT`, and the recorded `artifactSha256` matches the bytes copied out of the built image | a full in-image `pnpm install` + build of this monorepo; minutes |
| CI job **Build identity (disposable docker build)** | the context tier on every PR and every push to `main`; the real tier when the workflow is run by hand | — |

Exit codes, and only the first is evidence:

* **0 PASS** — every arm held. This is the only state to quote.
* **1 FAIL** — a build reported a commit it was not built from, or the identity survived
  with the metadata hidden, which means it never came from the metadata.
* **2 UNVERIFIED** — it ran, but an arm could not be exercised (no refs in the checkout,
  or HEAD detached). Not a pass. On CI this is almost always the checkout step: a
  detached HEAD resolves the SHA from `HEAD` alone, so hiding `.git/refs` changes nothing
  and arm C would be theatre.
* **3 UNAVAILABLE** — no Docker on this machine. The claim is **unproven here**, which is
  why it is not run on the Windows development box.

Two cautions before running it on the NAS:

* It builds **disposable** images tagged `care-build-identity-probe:*` and removes the
  container and the image on **every** exit path — a build that fails, a `docker create`
  that times out after the daemon made the container, and a `docker cp` that throws
  half-way are all covered, because a cleaner that only acts on success leaks exactly
  those cases. It starts nothing, touches no volume, and is not a deploy — but
  `--tier real` does write a full monorepo image to disk. Check
  `docker system df` first; the clinic's disk headroom is the reason the nightly dumps are
  the thing that must stay small, not this.
* It must be run from a **real clone**. In a linked `git worktree`, `.git` is a one-line
  pointer file, so no HEAD or refs can enter any context, and the harness answers
  UNVERIFIED rather than reporting a pass about a tree that cannot carry an identity.
  `/volume1/docker/care-erp-github/care-on-synology1` is a normal clone and is fine.
* Every exit, including the two declines above, writes the `--json` proof when the flag is
  given, with `verdict`, `exitCode` and an `abstain` reason. A CI artifact that appeared
  only when the answer was comfortable would be read as "nothing to see" instead of
  "this machine could not measure it".

**Measured, and what the measurement does not cover.** The first run of this proof anywhere
was CI, on 2026-10-15, at `5e54b561`: all ten arms PASS, the context tier in **24 s** of a
39 s job, on Docker server **28.0.4**. The NAS builds on Docker **24.0.2** — and the whole
reason this test exists is that the two builder generations are not known to agree on
whether `!.git/refs` re-includes a directory's children. So the CI pass proves the
mechanism and the wiring; it does not prove 24.0.2's ignore semantics, and arm C is exactly
the arm that would differ. Run `node scripts/docker-build-identity.mjs --tier context` once
in the NAS deploy checkout when it is quiet, and treat its exit 0 as the last of the three
numbers this section is asking for.



## 12c. The document volumes: what the database dump does not carry

Step 3 of §12 backs up PostgreSQL, and a dump restores rows. The uploaded referral letters,
bill photographs, expense attachments, scan sessions and site assets live on the named
volume `uploads_data`, outside every table, and the rendered PDF of a signed report can
point at them. Nothing scheduled has ever written that volume: measured read-only on the
clinic box on 2026-10-16 it holds 83 MB with no artifact naming it in any backup root
(`docs/CARE_ERP_BACKUP_COVERAGE.md` §3).

`scripts/synology-uploads-archive.sh` writes it in the same envelope the database job uses
— `.partial`, verify, publish, optional AES-256-CBC/PBKDF2 with a round-trip proof, then a
`.meta` sidecar — and `scripts/verify-uploads-restore.mjs` proves the artifact restores into
a throwaway directory it made and deleted.

```sh
# on the NAS, from the deploy checkout, reading the volume's host path:
sh scripts/synology-uploads-archive.sh --class uploads \
     --src /volume1/@docker/volumes/care-erp-github_uploads_data/_data \
     --dest /volume1/backup/care-erp/uploads
BACKUP_PASSPHRASE="$(cat /volume1/scripts/.pass)" \
  node scripts/verify-uploads-restore.mjs /volume1/backup/care-erp/uploads/<the artifact>.tar.gz.enc
```

**Read the verifier's answer as four states, not one.** `ARCHIVE FOUND` means the bytes
match their own recorded digest. `STRUCTURALLY VALID` means no member path walks outside the
restore directory, no member is absolute, drive-qualified or UNC, and no symlink, hard-link,
device or FIFO entry is present — checked before anything is extracted, and a refusal
extracts nothing at all, not "everything except the bad one". `ENCRYPTION VERIFIED` means
*this run* decrypted it; a sidecar that says `encrypted=yes` is a claim, not evidence.
`RESTORE VERIFIED` means every file was re-hashed against the `MANIFEST.sha256` carried
inside the archive. An older tool answered the first as if it were the fourth, and
`backup_verification` on the live database still has zero rows.

Two things this deliberately does not do. It is not installed: no DSM Task Scheduler entry
runs it, so until one exists the clinic has a script and not a backup — installing a
schedule on this box is the owner's call (§12 step ordering applies). And it never deletes:
retention is off unless `KEEP_DAYS` is a positive integer **and** `DELETE_OLD=1`, because
this clinic has lost documents to a tidy-up before. When it is armed its scope is the label —
only `backup_<label>_*.tar.gz` and its `.enc` form are candidates — which is why `--label` is
validated as a plain file-name fragment: it decides what gets deleted, and a `*` in it would
retire the other volume's archives in the same directory. Its output prints counts and hash
prefixes only — a file name on this volume is the patient-identifying part, and `--names`
prints exactly one, with that warning on the same line.

## 13. Secrets in tracked files — reported, not corrected here

`git ls-files` shows two tracked env templates that carry live values, not
placeholders: `deploy/synology/care.env` and `deploy/synology/hope.env`. In
`care.env` the keys with 64-character values include `SESSION_SECRET`,
`JWT_SECRET`, `BACKUP_PASSPHRASE`, `CRON_SECRET`, `SUPER_ADMIN_USB_KEY`,
`INTERNAL_API_KEY`, `OCR_WORKER_TOKEN`, `INTEGRATION_HOPE_SIGNING_SECRET`,
`HOPE_PARTNER_KEY` and a `DB_PASSWORD`; `hope.env` carries its own
`SESSION_SECRET` plus the partner key and callback secret. (The third tracked
template, `NAS_OVERNIGHT_ENV_PATCH.env`, holds only scheduler and Ollama
settings — no secrets.) `deploy-synology.sh` also appends two Hope integration
values into `.env` by name when they are missing, so the same secrets live in the
repository's history and in the script.

No file was deleted, rewritten or git-ignored as part of this checklist: rotating
these means re-issuing keys on CARE *and* HOPE, and purging history means a force-push
that every open branch must re-base onto. That is an owner decision with a downtime
window, and it should be its own change. There is no rotation procedure written down
in this repo yet — `CARE_ERP_BACKUP_RESTORE.md` only warns that changing
`SESSION_SECRET` makes older encrypted backups unreadable unless the previous value
is kept for the rotation window.

**Update 2026-10-15 (PR-I11A), and the paragraph above is now partly superseded.**
The Hope pair described in it is gone from every tracked file:
`HOPE_PARTNER_KEY` / `INTEGRATION_HOPE_SIGNING_SECRET` (with HOPE's
`CARE_PARTNER_KEY` / `CARE_CALLBACK_SECRET` copies) are blank in the templates,
`deploy-synology.sh` no longer appends them, neither bootstrap can fall back to a
committed default, the step-2c gate fails an armed host that is missing one or still
holds a published value, and CI runs
`node scripts/check-no-committed-secrets.mjs --baseline scripts/committed-secrets-baseline.json`
so nothing new can be added. Because this repository is public, those two values must
be treated as disclosed: **there is now a written procedure**,
`docs/hope-care-integration/06_CREDENTIAL_ROTATION.md`, and
`node scripts/integration-credential-posture.mjs` answers "which host still holds a
published value, and do the two sides agree?" without printing one.
Everything else in the list above is **unchanged and still live** — `JWT_SECRET`,
`SESSION_SECRET`, `BACKUP_PASSPHRASE`, `CRON_SECRET`, `SUPER_ADMIN_USB_KEY`,
`INTERNAL_API_KEY`, `OCR_WORKER_TOKEN` and `hope.env`'s own session key are recorded
in the baseline as the owner's rotation decision, each with its own blast radius
(`BACKUP_PASSPHRASE` seals the encrypted backups the warning above refers to; the
session keys sign every staff login).


## 14a. CARE → HOPE: the route a signed report has to travel

**What is wrong, measured rather than reasoned.** `node scripts/hope-route-probe.mjs
--container care-api --dns hope_hospital_app --dns-port 5000` was run read-only on the
production box on 2026-10-15:

| attempt | result |
| --- | --- |
| `http://192.168.1.137:7080/…` from the NAS host (the value `deploy/synology/care.env` ships) | `HTTP 401` — HOPE answers, and refuses the unsigned probe |
| the same URL **from inside `care-api`** | `TimeoutError` after 5 s — no answer |
| `http://hope_hospital_app:5000/…` from either | `ENOTFOUND` — the name does not resolve |

So the callback address that every existing check describes as configured and correct
has never carried a report. A container on this DSM cannot reach its own host's
published port (hairpin/DNAT is off), and CARE's `care-erp-github_default` and HOPE's
`hope_erp_network` are different networks, so neither stack can resolve the other's
name. `hope.integration` cannot see either fact: it reads configuration, and the
configuration is fine.

**What does not fix it.** Two other addresses do answer from inside a container today —
the bridge gateway `192.168.64.1:7080` and HOPE's container IP `192.168.48.4:5000`.
Neither is a permanent answer: Docker reassigns both when a container is recreated,
which on this box happens at every Container Manager update. Configuring one of them
buys a working route until the night it silently stops, with the outbox retrying into a
dead letter. The durable form is the peer's **network alias on a network both containers
join** — the name survives the recreate, which is the entire point of DNS.

**The change, when the owner approves it.** `deploy/synology/care-hope-network.override.yml`
creates one named bridge (`care_hope_net`) and joins `api` to it, keeping `default` so
the API is still attached to its own database. Measured against the live compose file
with `care-api` NOT restarted — resolved with `docker compose … config --format json`,
volumes sorted so a re-ordering is not miscounted as a change, base-vs-base as the
control:

| comparison | lines that differ |
| --- | --- |
| base vs base (control) | 0 |
| base vs base **+ override** | **1** — `"care_hope_net": null` added to `api.networks` |

Nothing else in the resolved config moves: no image, no port, no volume, no environment
value. Compose validates it (`config -q` exits 0). HOPE's stack must then join the same
network — `docker network connect care_hope_net hope_hospital_app` — which is a change
to *that* project's runtime and is not performed by anything in this repository.

**Order of work (each step verified before the next):**

1. `node scripts/hope-route-probe.mjs --container care-api` — record the blocked verdict
   you are starting from.
2. Preview: `docker compose -p care-erp-github -f docker-compose.yml -f
   docker-compose.override.yml -f deploy/synology/care-hope-network.override.yml
   config --quiet` — must exit 0. This applies nothing. The second `-f` is load
   bearing: compose stops auto-loading `docker-compose.override.yml` once any `-f`
   is passed, and that file carries the static addresses and the per-container
   `/etc/hosts` entries §14d explains. Without it, this command previews a stack
   that has already lost them.
3. With approval, apply it through Container Manager (or the same command from the
   deploy directory with `up -d` in place of `config`, and all three `-f`
   arguments). CARE restarts; Bill Desk and Accounting are down for the length
   of that restart, so this is a clinic-hours decision, not a maintenance one.
3b. Prove the pins survived the recreate before trusting anything else here:
   `docker inspect --format '{{.HostConfig.ExtraHosts}}' care-api` must print
   `db:192.168.112.3 redis:192.168.112.2`, and the Container Pins tile on
   `/radiology/operational-health` must read green. An empty list means whatever ran
   used a `-f` without the override file, and the stack is one wedged dockerd away
   from the 2026-11-22 outage.
4. Attach HOPE: `docker network connect care_hope_net hope_hospital_app`.
5. `docker exec care-api getent hosts hope_hospital_app` — the name must resolve.
6. Re-run step 1 with `--dns hope_hospital_app --dns-port 5000`. The candidate must read
   `HTTP 401` **from inside the container**. That is the pass condition: a status, not a
   connection.
7. Only then set `INTEGRATION_HOPE_CALLBACK_URL=http://hope_hospital_app:5000/api/integration/care-callback`
   — the container-DNS form with the path the receiver actually serves.
8. `PREFLIGHT_CHECK_HOPE_ROUTE=1 node scripts/ops-preflight.mjs` — `hope.route` must be
   PASS before a report is relied on.

**Rollback.** Remove the `-f` argument (or delete the override file) and re-deploy: the
stack returns to the single `default` network it runs on today. `docker network disconnect
care_hope_net care-api` and `… hope_hospital_app` undo the runtime membership without
touching either project's files. No data, no volume and no schema is involved in either
direction.

**What a routine deploy does about it now.** Everything above shares one weakness with the
repair that closed the 28 Nov incident, and it is the reason that incident lasted six days:
an attach belongs to the *container*, and `compose up -d --no-deps api web` builds a new
one, so every deploy silently drops it. `deploy.sh` now re-attaches `care-api` to
`$HOPE_NETWORK` (default `hope_erp_network`) after the cutover and then asks the running
container for an HTTP answer from `$HOPE_ALIAS:$HOPE_PORT` — any status counts, 401
included, because a refusal is a packet that arrived. It is warn-only, on the same principle
as the unarmed gate below: once the clinic is serving the new commit, a network that will not
attach is reported with the command that fixes it, never as a failed deploy.
`HOPE_LINK_AFTER_DEPLOY=0` opts out, and the closing banner's `HOPE link` line names which
state the box is in.

That is all it automates: joining CARE to a network HOPE already made. `hope_erp_network` is
still HOPE's *project* network, not a shared one, so it disappears if HOPE is ever recreated
without that name, and the step reports that instead of inventing a network — creating
`care_hope_net` through the override file (step 3) remains the shape to adopt if the route
has to survive a full recreate of both projects. Step 7 is already taken on the live box: the
outbox dials `integration_partners.callback_url`, and row 1 reads
`http://hope_hospital_app:5000/api/integration/care-callback`.

**Why the gate asks permission.** `hope.route` is `critical: false` and only runs with
`PREFLIGHT_CHECK_HOPE_ROUTE=1`. HOPE is not in clinical use; the Bill Desk is. A check
that can fail because a pre-launch peer is unreachable must never be able to stop a CARE
release — §2 of the deployment policy puts it that way round. The row is still emitted
unarmed, as NOT_APPLICABLE with the flag that would measure it, because an omitted check
is invisible and a declined one is visible.

---

## 14d. `docker-compose.override.yml` stops being read the moment anyone types `-f`

The pins that keep the ERP off Docker's embedded DNS live in
`docker-compose.override.yml`, not in `docker-compose.yml`, and the reason is
documented in that file's own header: `docs/CARE_HOPE_CREDENTIAL_ROTATION_RUNBOOK.md`
cites the base file by line number and `scripts/credentialRotationReadiness.test.mjs`
asserts those citations, so editing the base file near the api's environment block
breaks a check someone relies on mid-incident.

That separation is only safe while compose merges the file. Compose auto-loads it
**until any `-f` is passed** — after that, only the files named on the command line
are read, and nothing warns you. Measured on the NAS 2026-11-30, same directory,
same daemon (compose 2.20.1), counting lines in `config` output rather than trusting
anyone's reading of it:

| `docker compose -p care-erp-github …` | `ipv4_address` | `extra_hosts` blocks | name→address entries |
| --- | --- | --- | --- |
| `config` (no `-f`) | **4** | **4** | **5** |
| `-f docker-compose.yml config` | **0** | **0** | **0** |

The file declares six `extra_hosts` entries but only five render, because `migrate`
carries `profiles: [manual]` in the base file and `config` omits a profile-gated
service unless asked for it. That is a detail of the count, not of the failure: the
plain form pins every address the stack uses and the `-f` form pins none.

### What that cost, and how it hides

A deploy on 2026-11-29 at 21:19 IST recreated `care-api` and `care-web` through the
second form and every pin came off. Nothing noticed, because a container with no
`extra_hosts` simply asks Docker's embedded DNS, and that works — until the daemon
serving it wedges, which is the 2026-11-22 outage where nginx returned 502 for 27
minutes against a container `docker ps` called healthy.

The proof survives in a label compose writes on every container it builds, so this
is checkable rather than arguable:

```
care-db    …docker-compose.yml,docker-compose.override.yml   2026-11-26 02:44
care-api   …docker-compose.yml                               2026-11-29 21:19
```

`com.docker.compose.project.config_files` records the exact `-f` list that built the
container. Compare it against `docker inspect --format '{{.HostConfig.ExtraHosts}}'
care-api`, which was `[]` for that whole day.

The offender was not `deploy.sh` — its `dc()` runs compose with no `-f` (line 611),
which is why the 11-26 containers carry both files. It was an ad-hoc script left in
`/volume1/docker/care-deploy-logs/deploy-20261129T152615Z.sh`, which sets
`COMPOSE="$REPO/docker-compose.yml"` and passes `-f "$COMPOSE"` seven times. Any
hand-written deploy path has the same defect, which is why the fix below is an
assertion rather than a warning in a document.

### Use one of these three forms

```bash
# 1. preferred — no -f at all, so the override merges automatically
bash deploy.sh

# 2. a hand-run compose command from the deploy directory
cd /volume1/docker/care-erp-github/care-on-synology1
docker compose -p care-erp-github up -d --no-deps api web

# 3. if a -f is genuinely required, name ALL THREE files, base then override
docker compose -p care-erp-github \
  -f docker-compose.yml -f docker-compose.override.yml \
  -f deploy/synology/care-hope-network.override.yml config
```

### How the box now catches it

`recover-guard.sh` runs a read-only pin leg every 5 minutes (root cron, so it can
see container config the api container cannot). It parses the pins out of
`docker-compose.override.yml`, reads what the containers actually hold from
`docker ps` + `docker inspect`, and writes
`/volume1/docker/care-deploy-logs/static-pins-state`. The Operational-health page
turns that into a **Container Pins** tile and `ops.static_addressing` names each
absent pin as `service/TYPE/name`. It grades only services whose container is
*running*, so the one-shot helpers do not hold a permanent red: the first production
tick on 2026-11-30 found `care-db-patch-v2` and `care-schema-verify` sitting
`Exited (0) 10 days ago` with empty `ExtraHosts` and reported `unpinned missing=2`
while the four services that answer for the clinic were pinned correctly. A stopped
container resolves nothing, so those pins are now counted as `stale` and named in the
PASS sentence — not ignored, because `docker start` on such a helper brings it back
with whatever config it was created with.

Nothing in the leg recreates a container. Re-applying a dropped pin is a recreate,
which is a clinic-hours decision — take the deploy lock first, then use form 2 above,
then re-read the tile.

### Undo

Removing the pins does not need this section: delete
`docker-compose.override.yml` from the deploy directory and re-deploy with form 2, and
the stack returns to dynamic addresses and embedded-DNS resolution — the state that
produced the 2026-11-22 outage.

---

## 15. `deploy.sh` now lives in the repository; the NAS path points at it

The script the operator runs has always been `/volume1/docker/care-erp-github/deploy.sh`,
and that file lived **outside Git**. Nothing about it could be reviewed, tested or
reverted: not the `git reset --hard HEAD` rollback it ran on a failed migration, not the
fact that its schema-verification step could not fail because the verifier exited 0 even
when it printed `✗ SCHEMA VERIFICATION FAILED`, not the health check that looked only at
`care-api` and never at the web container the radiologists actually open.

It is now the repository's own root-level `deploy.sh`, version-controlled, reviewed and
tested like every other file. `scripts/deployScript.test.mjs` runs it for real against
stub `git`/`docker`/`curl` (43 scenarios, each asserting the exact sequence of operations
the script chose) plus a 42-mutant battery that breaks one protection at a time and fails
if any scenario stops noticing. The NAS path becomes a symlink to it, so the command the
clinic types does not change:

```sh
/volume1/docker/care-erp-github/deploy.sh            # deploy origin/main
/volume1/docker/care-erp-github/deploy.sh --check    # rehearse; changes nothing
```

**It writes one key in `.env`, and only at build time.** `GIT_COMMIT` is a *build*
argument: compose reads it out of `.env` while the image is being built, and the running
container compares it with the commit its own build context resolves. When the two
disagree, `/api/health` reports `staleStampDetected=true`. Measured on this box on
2026-11-12, after a `deploy.sh` run: `.env` still named the commit the previous day's
deploy had stamped (`876009017d39…`) while the image was `939ba3474204`, and the flag was
`true` — because only the old `deploy-synology.sh` ever refreshed that key. So `deploy.sh`
rewrites that single line immediately before the build (never after: the image is already
baked by then). It writes
the whole file to a scratch name, checks that removing the `GIT_COMMIT` lines from the old
and the new file leaves **identical bytes**, and only then renames it into place — so the
proof that no secret moved is a yes/no comparison, and the script never prints a byte of
`.env` anywhere. If anything about the file is unexpected (a symlink, not owned by you, a
duplicate key, a rewrite that would touch a second line) it leaves `.env` exactly as it
was, says why, and continues: an unstamped deploy costs an honest `staleStampDetected`
flag, never the deployment. `--check` writes nothing at all.

`deploy-synology.sh` (§12) is untouched and remains the Container-Manager-era script.
This is deliberately **one** routine deploy script, not a framework: no third copy, no
wrapper, no config file, nothing to install.

**One-time conversion, on the NAS, as the account that deploys** (no sudo needed):

```sh
cd /volume1/docker/care-erp-github
ln -sfn care-on-synology1/deploy.sh deploy.sh
ls -l deploy.sh                      # must end in  -> care-on-synology1/deploy.sh
ls -l care-on-synology1/deploy.sh    # must be -rwxr-xr-x, or the symlink will not run
```

`ln -sfn` replaces the file it points at, and the file it replaces is the only copy of
the old behaviour. If you want to keep that copy, save it somewhere that is not the
repository directory — e.g. `cp -p deploy.sh /volume1/docker/deploy.sh.pre-symlink` — so
it cannot turn into a fourth script or show up as a dirty checkout.

**Two things to know about the shape.**

1. A deploy advances the checkout, which rewrites `deploy.sh` **while that very script is
   still running**. Bash reads a script lazily, so the process keeps interpreting the text
   of the commit it started from: every line after the fast-forward — the build, the
   migration, the schema verify, the health gate — runs under the *previous* commit's
   rules. That is not safe: the protections a deploy just pulled in are the ones this
   deploy needs, and the run that pulled them cannot see them. It is also invisible —
   nothing in the output says "the rules changed halfway and I did not notice".

   Measured on the last production deploy
   (`/volume1/docker/care-deploy-logs/deploy-20261113T024507Z.log`): that run fast-forwarded
   `64dec701 → 85b34998`, which is PR #1347 — the commit that replaced the one-shot
   healthz curl with a poll to a deadline. It built and recreated the images carrying that
   fix, saw both containers healthy at 20 s with nginx answering on 8888, and then stopped
   the deploy on **one** curl returning 503, quoting
   `http://127.0.0.1:8888/api/healthz is not OK — the API or its database is unhealthy even
   though the containers report healthy`. That sentence is not in `85b34998` at all; it is
   the gate the run had just deleted, still answering from the pre-fast-forward text. New
   code in the images, old gate in the process — and the deployment it refused had
   succeeded: measured 2026-11-13 04:53:58Z, `/api/healthz` is 200 and `/api/health`
   reports `commit 85b34998b43f`.

   So `deploy.sh` fingerprints itself (`deploy.sh:206-209` — `cksum` of the path it was
   invoked as, resolved to an absolute path so a symlink does not fingerprint the pointer)
   and re-fingerprints after step 3 (the `if [ "$SELF_LOADED" != "$(self_fingerprint)" ]`
   test, immediately after the fast-forward report). If the bytes changed, it re-runs
   **the checkout's current script with the same arguments** via `exec bash "$SELF_SRC"
   "$@"`, so the leg that touches the clinic is the version that is now in Git. The second run
   announces itself (`run 2 of 2 — re-executed by the deploy that moved this checkout`,
   `deploy.sh:344-346`) so nobody reads it as a second deploy.
   Two bounds on that handover. If the file changes **again** while run 2 is going, it does
   not loop: it warns that it is continuing with the text already loaded and names the
   directory that is being written into. And if the checkout did **not** move, nothing
   happens at all — one process, one run, no re-exec. Scenarios
   `R1-moved-script-hands-the-run-to-the-new-text`,
   `R2-a-second-move-in-the-same-run-warns-instead-of-looping` and
   `R3-an-unmoved-checkout-never-reexecs` measure the three cases; mutants `RW0`–`RW4`
   prove each of them is load-bearing (drop the fingerprint and a moved checkout is
   invisible; drop the once-only guard and a repeated move execs forever; keep the deploy
   lock across the handover and run 2 refuses itself).
   The lock is *released* before the `exec` rather than recognised by process id, and that
   distinction still holds: the run that hands over and the run that continues are two
   different bashes, so no pid the second one writes can match the first one's `$$`. Within
   ONE run the pid does match, and that match is what the release at the bottom of
   `deploy.sh` relies on — it cannot be an EXIT trap, because the body runs as
   `main "$@" 2>&1 | tee "$LOG"`, i.e. in a pipeline subshell, and the NAS's bash 4.4.23
   does not run a pipeline subshell's EXIT trap. Measured 2026-11-13 with both legs on the
   clinic box: `main | tee` leaves `/tmp/care-deploy.lock` behind, `main > /dev/null` clears
   it, and bash 5.3 does either correctly — which is why three production deploys leaked the
   lock and no development machine ever reproduced it. A leaked lock is not untidiness: the
   recovery guard refuses to act while it exists. Two operators on two terminals are still
   stopped — the second one's pid is genuinely different, and a run that was refused never
   deletes the lock it was refused on.
2. If `git status` ever reports `deploy.sh` as modified on the NAS, fix it in the
   repository (`git checkout -- deploy.sh`), not by editing the NAS path. The NAS path is
   a pointer now; editing it would edit the tracked file.

## 16. `docker-daemon-probe.sh` — what the "Docker Daemon" light reads

My Daily Summary has a street light called **Docker Daemon** (the "CARE / Core" rows, beside
Auto-Recovery). It is the standing answer to a question that until now could only be asked
by hand, after the damage: *did dockerd do something bad overnight?* The 2026-11-10 boot and
the 2026-11-12 daemon restart both behaved differently, and both were found by the desk in
the morning.

A **read-only** host script samples the daemon every 5 minutes over `/var/run/docker.sock`
and renames a small `key=value` sample into `/volume1/docker/care-deploy-logs/`. The API
reads that file through the bind mount `docker-compose.yml:493` — one read-only
`${DEPLOY_LOGS_HOST_DIR}` mount, already declared for the recovery guard and shared with
this — so this ships with **no compose change, no new secret, and no socket inside
the container** (`care-api` never needs root over the box). The file is written by the host,
so the light keeps telling the truth during the outage it reports — including when
`care-api` is the broken thing. It restarts nothing, takes no lock, and is safe to leave
running through a deploy.

It is deliberately **not** folded into `recover-guard.sh`: that script exits before running
its child whenever the last recovery failed, which would make this light go stale exactly
when a recovery has gone wrong.

**One-time install on the NAS**, as the account cron runs it (`abinash`). Same symlink rule
as §15, so a change on `main` cannot silently fail to reach the box:

```sh
cd /volume1/docker/care-erp-github
ln -sfn care-on-synology1/docker-daemon-probe.sh docker-daemon-probe.sh
sh docker-daemon-probe.sh && cat /volume1/docker/care-deploy-logs/docker-daemon-state
tail -3 /volume1/docker/care-deploy-logs/docker-daemon-events
```

Then one line in `/etc/crontab` (as root — DSM's Task Scheduler rewrites that file whenever a
scheduled task is saved in the UI, which is how the guard's line has gone missing before, and
why this light goes **red** rather than green after 15 minutes without a sample). `sh` is
written out rather than relying on the executable bit, because a `git checkout` on the box is
not guaranteed to keep it:

```
*/5 * * * * abinash sh /volume1/docker/care-erp-github/docker-daemon-probe.sh > /dev/null 2>&1
```

Nothing is piped to a log file on purpose. Every tick's line is already in the bounded
`docker-daemon-events` ledger and the latest sample is in `docker-daemon-state`, so a redirect
would only grow an unbounded file nobody reads; a broken symlink or a deleted crontab line is
caught by this light going red rather than by tailing stdout. To watch one tick, run it by hand.

**What it can say, and what it refuses to say.** `ping=down` is only ever a *proved* refusal
to answer (curl could not connect, or timed out). Anything that merely stops the probe from
knowing — no `curl` on PATH, an option the box's curl does not support, an unreadable pid
file — is `unknown`, which the light reports as amber "cannot tell", never as an outage and
never as health. A dockerd restart is detected from the mtime of `/var/run/docker.pid`, which
survives the daemon being down, and is separated from a NAS reboot by `/proc/uptime`. Live-
restore comes from the daemon's own `/info`, not from `dockerd.json` (root 0600), so it
reports what is actually running. An outage nobody watched is recorded with
`ev_dark_s=unknown` — the probe will not print a zero-length outage it did not see.

Honest limit: a stall that begins and ends inside one 5-minute tick is not observable by a
5-minute poll, and a container start-stamp change cannot be attributed — a daemon kill, the
recovery script's own restart and a deploy's recreate all look the same, so the light reports
the change and names no cause.

### 16a. The memory series (since 2026-11-26)

The probe now also samples memory in the same tick, with **no extra daemon call** and no root.
It writes one more file beside the other two:

```
/volume1/docker/care-deploy-logs/docker-mem-samples.log
```

One line per 5-minute tick, newest last, capped at `MEM_KEEP` lines (default 4,032 = 14 days):

```
<utc iso> avail=<MB> swap=<MB> load=<1min> scan=<pgscan_direct_normal> \
  care-api=<nowMB>/<peakMB>/<limitMB>/<failcnt>  … one per care container
```

The same readings, minus the per-container trend columns, are added to `docker-daemon-state`
(`mem_avail_mb`, `mem_total_mb`, `swap_used_mb`, `load1`, `reclaim_scans`, `reclaim_delta`,
`mem_now`, `mem_peak`, `mem_highest_mb`, `container_ids`). **The light ignores all of them** —
`parseDaemonState` skips keys it does not model — so this ships with no page change, and the
daily summary cannot start lying about memory before anyone has read it.

Why it exists: a memory ceiling for `care-api` can only be chosen from **peaks across real
clinic days**, and `docker stats` is one instant that nobody is standing in front of. Measured
26 Nov on this box: `care-api` at 833 MiB *now* against a 4,178 MiB *all-time peak* for its
current life, with no limit declared. A ceiling set from the first number alone would have cut
the ERP over at a busy hour.

What the columns are, because three of them are not what they look like:

- `peak` is `memory.max_usage_in_bytes` — the high-water mark **for the container's current
  life**, so the line where it steps down to ~0 *is* the recreate. That is how a deploy's
  before/after gets read without anyone at the box, and it is why tonight's deploy doubles as
  the 4,178 MiB baseline's replacement.
- `failcnt` counts the times the kernel refused this container. Unbounded is not the same as
  safe: the two ERP backup containers on this box carry **176,520** and **58,591** refusals
  against their 3,072 MB / 512 MB limits (measured 26 Nov), while every unlimited container
  reads 0. That is the evidence for the other side of the capacity question — the relief is in
  those two jobs, not in clipping the API.
- `scan` is `pgscan_direct_normal` from `/proc/vmstat`, **cumulative since boot**, so only the
  difference between two ticks means anything (`reclaim_delta`; `unknown` after a reset, never a
  negative rate). Direct reclaim is the kernel making a allocating process wait for memory,
  which is the mechanism the 26 Nov storm ran through.
- `limit` prints `0` for "no limit", because cgroup v1's sentinel
  (`9223372036854771712`) is 19 digits and would otherwise read as a petabyte ceiling. Same
  word `docker inspect` uses for an unpinned container.

The pressure reads deliberately sit **outside** the `ping=ok` guard: during an outage `/proc` and
the cgroup tree still answer, and the memory pressure is the reason the daemon went dark. So the
series keeps growing through the incident it exists to explain, and the incident row in
`docker-daemon-events` carries `avail=/swap=/load=/reclaim_delta=` on the same line as the event.

Nothing is invented where a number is missing. A container with no cgroup directory reads
`unknown`, not `0`; when no container yielded a number at all the state fields say `unknown` and
the log's container columns collapse to `none`; and when neither `/proc` nor the cgroup tree can
be read the probe writes **no line at all**, because 4,032 lines of the word `unknown` look like a
series and answer nothing. On a cgroup-v2 or rootless host this is the normal state: the log's
host fields still fill and the container columns say `none`.

`scripts/dockerDaemonProbe.test.mjs` runs the real script against stub `curl`/`stat`/`mv`
(24 scenarios), feeds each resulting file through the real `parseDaemonState` + the
`ops.docker_daemon` check, and then breaks one protection at a time (25 mutants) to prove the
scenarios notice. Measured 2026-11-26 on a Windows workstation: **25/25 pass in 532.91 s**
(the battery alone is 291.83 s), and that same run is what caught the one defect this section
documents — a host with no cgroup tree used to print `care-db:unknown care-api:unknown …`, which
is four entries where nothing was measured (S21/S24, mutant M23):

```sh
node node_modules/vitest/vitest.mjs run scripts/dockerDaemonProbe.test.mjs --no-file-parallelism
```

## 17. The freshness gate — what the "Backup Dumps" light reads

My Daily Summary has a street light called **Backup Dumps**, in the backup group beside
**Backup** and **Backup Verify**. It answers a question those two cannot: *is there a dump on
this box at all, and is anybody still making it?*

**Backup** (`backup.age`) reads CARE's own backup ledger — the table the job that fails is the
job that writes. **Backup Verify** (`backup.restore_verified`) reads the last restore someone
chose to run. Measured 2026-11-23: the host-side producer `erp-backup-runner` had sat
`Exited(130)` since 19 Nov 17:23, and both of those stayed green the whole time, along with
Duplicati's own `Errors: []` on both destinations and the runner's compose healthcheck — a
stopped container is never health-checked. Duplicati faithfully shipped a four-day-old database
to two off-box copies and reported success doing it. Every alert email on this box is refused
by Gmail since 17 Nov, so nothing rang.

The gate is therefore a **bystander in another container**: `erp-backup-freshness`, which holds
no credentials, opens no database connection and mounts `/volume1/docker/ERP-BACKUPS`
read-only. Every `FRESHNESS_INTERVAL_MINUTES` (compose default 30) it checks each app in
`FRESHNESS_APPS` (default `care hope`) for a newest `*.dump` that is non-empty, younger than
`FRESHNESS_MAX_AGE_HOURS` (default 26) and has its `.sha256` beside it. Its exit code is the
verdict, so DSM Container Manager shows an **Unhealthy tile** — the only alert channel on this
box that actually works.

It then renames the same verdict into `/volume1/docker/care-deploy-logs/backup-freshness-state`
as `key=value` lines. That is the directory §16 already describes and `care-api` already mounts
**read-only**, so this ships with no compose change to CARE, no new secret, and no socket in
the container — and CARE can read the verdict that judges its own backups but can never write
it. The write is temp-file + `mv`, so the API never reads a half-written record, and a failed
write never changes the exit code: the tile and the file cannot disagree.

```
at=1795409998
rc=0
limit_hours=26
care=fresh
care_age_hours=1
hope=fresh
hope_age_hours=1
```

`ops.backup_freshness` reads it the same way the Docker Daemon light reads its probe. The
producer is deliberately **not** in this repository: it lives with the rest of the backup stack
in `/volume1/docker/erp-backup-infrastructure`, on the box that holds the dumps, and the file
above is the only contract between the two.

| record | light | why |
|---|---|---|
| no deploy-logs directory at all | grey **SKIPPED** | a dev box or CI is not a clinic with dead backups |
| directory mounted, no readable record | amber **UNKNOWN** | the gate never finished a pass, or its `/deploylogs` bind is missing |
| no record newer than 90 min (3 × the 30-min interval) | red **FAIL** | a stopped *bystander* — the same silence as the 19 Nov cause |
| `care=stale / no-dump / empty / no-hash / unreadable` | red **FAIL** | the producer broke; each verdict gets its own sentence and fix |
| `care=fresh` but `rc=1` (another app breached) | amber **WARNING** | CARE's data is safe today; the box is not |
| `care=fresh`, `rc=0` | green **PASS** | with the limit quoted and what it does not prove |

Staleness outranks the verdicts, as it does for the guard and daemon lights: a record nobody
refreshed is a claim about the past, and for this light the silence *is* the incident.

**Check it by hand**, as `abinash` on the NAS:

```sh
cat /volume1/docker/care-deploy-logs/backup-freshness-state
bash -l -c "docker ps -a --filter name=erp-backup-freshness --format '{{.Status}}'"
bash -l -c "docker exec erp-backup-freshness sh /scripts/freshness.sh"; echo "gate-exit=$?"
bash -l -c "docker exec -e BACKUP_ROOT=/backups erp-backup-runner sh -lc 'ls -1t /backups/care/database/intraday/*.dump | head -1 | xargs ls -l'"
```

The last two must agree; if the tile is Healthy but the file is old, the loop died inside the
container and the healthcheck is not watching it.

**Honest limit.** This light proves that a fresh, hashed dump *exists on the NAS*. It does not
prove a copy left the box — the gate sees only the dump tree, and Duplicati's own job list is
not readable from CARE (its API answers 401 to every attempt from here). The console link for
that is on **Backup & Replication**, set in Settings → Clinic Info → Backup console URL.
`-1` in `<app>_age_hours` means there was no file to time, which the parser keeps distinct from
0: absence is not freshness.




## 18. `recover-guard.sh`'s cert leg — what the "LAN Certs" light reads

The renewal job has written its own verdict file every Sunday since the LAN path
went up, and nothing read it. Worse, its `OK` does not mean what it looks like:
`ok` there is a string comparison between the certificate **installed** in DSM and
the one a live handshake **served**, and it never reads `acme.sh`'s exit code. If
the Cloudflare token dies, `--renew` changes nothing, the copy step copies the same
old certificate, installed still equals served, and the record keeps reading:

```
/volume1/docker/hope-lan/last-renew-status.txt:2026-11-28T23:00:20Z hope.caredeoghar.com=OK(89 d) ohif.caredeoghar.com=OK(89 d) caredeoghar.com=OK(89 d) hope.caredeoghar.com=200 caredeoghar.com=200
```

Verbatim from the box on 2026-11-29. The only signal in that line is the number in
brackets, and it is the difference between a quiet morning and three counter PCs
showing a hard TLS error — a pinned `hosts` entry has no fallback address to
degrade to.

So every 5-minute tick — and **before** the guard's own disarm gate, because a
certificate does not stop expiring because the guard is disarmed — the leg parses
that file and renames a summary into the same directory §16 and §17 already use,
which `care-api` already mounts read-only. No compose change, no new secret, no
socket in the container, and `rc` is never touched: this block reads two files and
writes one record.

```
at=1795975220
status=ok
record=/volume1/docker/hope-lan/last-renew-status.txt
renew_at=1795906820
renew_at_src=record
renew_age_h=19
names=3
bad=0
min_days_left=89
hope.caredeoghar.com_verdict=OK
hope.caredeoghar.com_days_left=89
ohif.caredeoghar.com_verdict=OK
ohif.caredeoghar.com_days_left=89
caredeoghar.com_verdict=OK
caredeoghar.com_days_left=89
```

`renew_at_src` is `record` when the leg could read the UTC stamp inside the file —
which it prefers, because an `mtime` moves if the file is ever copied — and
`mtime` when it had to fall back to the filesystem. `unknown` means neither worked,
and the light then says so instead of dating the renewal to 1970.

| record | light | why |
|---|---|---|
| no `hope-lan` directory, so no record file | grey **SKIPPED** | a dev box never had the LAN certificate job |
| directory mounted, no parsable record | amber **UNKNOWN** | the guard here predates the leg, or its cert block could not write |
| the guard's own tick older than 15 min | amber **UNKNOWN** | the same dead crontab the Auto-Recovery light is already red for — deliberately not a second red for one fault |
| any name under 21 d | red **FAIL** | three of this box's weekly cycles have now failed; the fix is the token, not the certificate |
| a `FAIL` row | red **FAIL** | nginx serves something other than the file on disk — the two-store trap |
| a row with `unknown` days | red **FAIL** | its own handshake returned nothing, which is a listener that does not answer, not an expiry |
| every name clear but `renew_age_h` over 240 h | red **FAIL** | 89 days is a claim about a certificate measured last month; a schedule that stopped cannot renew |
| names clear, timed inside this cycle | green **PASS** | lists the names it saw and the shortest, so an omission stays visible |

The two numbers the light judges are configurable in one place each and mirrored in
the other: `CERT_WARN_DAYS_LEFT` / `CERT_RECORD_STALE_HOURS` in this script,
`certWarnDaysLeft` / `certRenewStaleHours` in `DEFAULT_THRESHOLDS`. 21 d is three
weekly cycles against a 90-day certificate, and 240 h is the weekly cycle plus
three days of slack for a missed Sunday.

**Check it by hand**, as `abinash` on the NAS:

```sh
cat /volume1/docker/care-deploy-logs/cert-freshness-state
cat /volume1/docker/hope-lan/last-renew-status.txt
tail -40 /volume1/docker/hope-lan/renew.log
sudo synoschedtask --get id=3
```

`synoschedtask --get id=3` is the proof the schedule is alive at all: read **Next
Trigger**, because a past one with no new record is exactly the failure the
staleness row above catches. To run a cycle now:

```sh
sudo synoschedtask --run id=3 check_time=0 check_status=0
```

Without those two flags the command answers 0 and skips the job, which is how a
dead schedule survived a month of confident hand-checking. To renew one name
directly, the command the panel prints is the one this box uses:

```sh
sh /volume1/docker/care-pacs/acme-host/acme.sh --home /volume1/docker/hope-lan/acme.sh --renew -d <name> --ecc --force
/usr/syno/bin/synosystemctl reload --no-block nginx
```

**Honest limit.** This leg can only speak about the names the renewal job scored,
so a hostname quietly removed from `renew-certs.sh` leaves no row here and no
alarm — that is what the PASS message's explicit list is for. It proves the job
believed installed==served at `renew_at`, and the days left at that instant; it
does not re-verify DSM's stores itself. And it never renews anything: swapping the
TLS material every desk PC is pinned to does not belong inside a root cron whose
other job is restarting containers.
