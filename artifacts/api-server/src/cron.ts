import cron from "node-cron";
import { db, pool } from "@workspace/db";
import {
  emailSettingsTable, billsTable, billAuditsTable, paymentsTable,
  doctorsTable, commissionRulesTable, orderTestsTable, ordersTable, testsTable,
  dicomNodesTable, dicomPullJobsTable, whatsappSettingsTable,
  expensesTable, patientsTable,
  clinicSettingsTable, commissionStatusEventsTable,
  patientReportsTable, radiologyStudiesTable, testTokensTable,
} from "@workspace/db/schema";
import { sendDailySummaryEmail, sendMonthlyAuditEmail } from "./email";
import { runBooksSanity } from "./routes/books-sanity";
import { exportDatabaseSql, exportDatabaseSqlFallback, CONFIG_BACKUP_TABLES, unprovenDumpDir, PRIVATE_FILE_MODE } from "./routes/backupReplication";
import { promises as fsp } from "fs";
import nodePath from "path";
import { auditRunsTable, watchdogStatusTable } from "@workspace/db/schema";
import { gte, and, lte, eq, inArray, isNull, or, lt, sql, ne } from "drizzle-orm";
import { encryptBackupFile, resolveBackupPassphrase, sha256File, verifyBackupRoundTrip } from "./lib/backupCrypto";
import { formatBackupRunProof } from "./lib/backupJobEvidence";
import { decideBackupRun, describeSchedule, formatLocalMinute } from "./lib/backupSchedule";
import {
  NEVER_ATTEMPTED,
  afterSummaryFailure,
  retryDelayMs,
  suppressedSinceLastLog,
  summaryAttemptGate,
  type SlotBackoff,
} from "./lib/dailySummaryBackoffPure";
import {
  RESTORE_VERIFY_SCHEDULE_DEFAULT,
  describeRestoreVerifyCadence,
} from "./lib/restoreVerifySchedulePure";
import { latestVerifiableBackupArtifact, describeBackupArtifactSource, RESTORE_VERIFIABLE_BACKUP_TYPES } from "./lib/backupArtifact";
import { buildBackupMeta, buildCensusBracket, backupMetaPath, type RawCensusRow } from "./lib/backupMetaSidecar";
import { RESTORE_CORE_TABLES, censusSql } from "./lib/restoreVerification";
import { resolveClinicalArchiveDir } from "./lib/clinicalArchiveLocation";
import {
  startDimsePullAgent,
  stopDimsePullAgent,
  isDimsePullAgentRunning,
} from "./services/dicom-pull-agent/dimse-agent";
import { runRadiologyJobTick, countDueJobs } from "./lib/radiologyJobs";
import type { OvernightClaimWindow } from "./lib/ai/overnightClaimWindow";
import type { OvernightOpsControls } from "./lib/ai/overnightOpsControls";
import type { StudyAgeConfig } from "./lib/ai/legacyBacklogHold";
import { PACS_REARCHIVE_JOB, RADIOLOGY_JOB_HANDLERS } from "./lib/radiologyJobHandlers";
import { runScheduledAuditChainVerification } from "./lib/auditVerification";
import { todayIST, istHourMinute } from "./lib/istDate";
import { isClinicPeakHours, clinicPeakHoursLabel, isXrayModality } from "./lib/clinicPeakHours";
import { runBillLinkReconcilerIfDue } from "./lib/pacs/billLinkReconciler";
import {
  markRadiologyJobConsumerRegistered,
  recordRadiologyJobCronTick,
} from "./lib/radiologyJobConsumerHeartbeat";
import { classifyPaymentMethod, isDigitalSettlement, isPhysicalCash } from "./lib/paymentMethodClassifier";
import {
  calcTestCommission,
  applyDiscountDeduction,
  computeCommissionHold,
  indexCommissionBillsByOrderId,
  isCommissionBillEligible,
  NEEDS_REPORT_STATUS,
  buildTestNameAliasIndex,
  rulesForDoctor,
} from "./lib/commissionCalc";

let currentTask: ReturnType<typeof cron.schedule> | null = null;
let radiologyJobConsumerStarted = false;
let overnightAiTickInFlight = false;
let overnightAiInterval: ReturnType<typeof setInterval> | null = null;
let otherRadiologyJobsStarted = false;
let aiReportComposeConsumerStarted = false;
// Track already-fired events per day to avoid double-firing
const firedToday = new Set<string>();

export function startCronScheduler() {
  scheduleDaily();
  scheduleBillLinkReconciler();
  scheduleCommissionReconcile();
  scheduleDeferredPaymentVouchers();
  scheduleDicomAutoPull();
  scheduleMonthlyAudit();
  scheduleMonthlyReferralSummary();
  scheduleBankingAutoSync();
  scheduleFraudDetection();
  scheduleAutomatedBackups();
  scheduleRestoreVerification();
  scheduleBackupDeadMan();
  scheduleSessionIdleSweep();
  scheduleAuditLogPurge();
  schedulePacsPullerWatchdog();
  scheduleArrivalWatch();
  scheduleWhatsappReminders();
  scheduleWhatsAppOutboxDispatch();
  scheduleRecall();
  scheduleFeedbackInvites();
  scheduleOpsAnomalyScan();
  startRadiologyJobConsumer();
  startAiReportComposeJobConsumer();
  startOtherRadiologyJobConsumer();
  scheduleAuditChainVerify();
  scheduleQueueDisplayAlerts();
  scheduleInventoryLowStockAlerts();
  scheduleEmergencyMasterPush();

  // Start the in-process DIMSE pull agent if enabled.
  // When ENABLE_DICOM_PULL_AGENT is set, the agent polls for pull jobs and
  // executes C-FIND / C-MOVE natively via dcmjs-dimse (no external PC needed).
  const enableDimse =
    process.env["ENABLE_DICOM_PULL_AGENT"] === "1" ||
    process.env["ENABLE_DICOM_PULL_AGENT"] === "true";
  if (enableDimse && !isDimsePullAgentRunning()) {
    startDimsePullAgent();
    console.log("[cron] In-process DIMSE pull agent started");
  }
}

/** Push the minimum master-data snapshot to DS225+. Interval is
 * EMERGENCY_MASTER_SYNC_INTERVAL_HOURS (default 6). Hourly tick + skip-if-fresh
 * plus a Postgres advisory lock so duplicate API/worker processes cannot both push.
 */
function scheduleEmergencyMasterPush() {
  cron.schedule("17 * * * *", async () => {
    try {
      const { pushEmergencyMasterIfConfigured } = await import("./lib/emergencyNasClient");
      const result = await pushEmergencyMasterIfConfigured("scheduler");
      if (result.ok && "skipped" in result && result.skipped) {
        console.log("[cron] emergency master push skipped:", result.reason);
      } else if (!result.ok) {
        console.warn("[cron] emergency master push failed:", result.error);
      } else {
        console.log("[cron] emergency master push ok", result.syncedAt);
      }
    } catch (err) {
      console.warn("[cron] emergency master push skipped:", err instanceof Error ? err.message : err);
    }
  });
}

// ── Phase P3: AI Scheduler modes (Night Batch / Reprocessing / Learning) ─────
// Each handler is internally gated by the ff_radiology_ai master flag, so these
// crons are a hard no-op until an admin enables AI. They only ENQUEUE onto the
// existing radiology job engine — no new worker or queue is created here.
function scheduleAiSchedulerModes() {
  // Night Batch — every 15 minutes around the clock. runNightBatch() itself
  // checks the configured night window (default 17:00–10:00 IST) and is a
  // no-op outside it. Do NOT hard-code 23–05 hours here — that conflicted with
  // the configurable clinical window.
  cron.schedule("*/15 * * * *", async () => {
    try {
      // Night window overlaps morning peak (08:00–10:00 IST by default). Do not
      // enqueue AI shadow work while the desk is billing — the minute job tick
      // would still drain those rows and contend for GPU/CPU/DB/Orthanc.
      if (isClinicPeakHours()) {
        return;
      }
      const { runNightBatch } = await import("./lib/ai/schedulerService");
      const r = await runNightBatch();
      if (r.skippedWindow) return;
      if (r.enqueued > 0) console.log(`[cron] AI night batch: enqueued ${r.enqueued}/${r.considered}`);
    } catch (err) {
      console.error("[cron] AI night batch failed:", err);
    }
  });
  // Scheduled Reprocessing — weekly, Sunday 02:00.
  cron.schedule("0 2 * * 0", async () => {
    try {
      const { runScheduledReprocessing } = await import("./lib/ai/schedulerService");
      const r = await runScheduledReprocessing();
      if (r.enqueued > 0 || r.refusedByAgeWindow > 0) {
        console.log(
          `[cron] AI reprocessing: enqueued ${r.enqueued}/${r.considered}`
          + ` (window ${r.studyAgeWindow}, ${r.refusedByAgeWindow} outside it not re-enqueued)`,
        );
      }
    } catch (err) {
      console.error("[cron] AI reprocessing failed:", err);
    }
  });
  // Learning aggregation — weekly, Sunday 03:00 (no auto-retrain; summary only).
  cron.schedule("0 3 * * 0", async () => {
    try {
      const { runLearningAggregation } = await import("./lib/ai/schedulerService");
      const summary = await runLearningAggregation();
      console.log(`[cron] AI learning aggregation:`, summary);
    } catch (err) {
      console.error("[cron] AI learning aggregation failed:", err);
    }
  });
  console.log("[cron] AI scheduler modes registered (gated by ff_radiology_ai; window from ai_scheduler_config)");
}

// ── BEND-1: durable radiology job runner ─────────────────────────────────────
// Every minute: requeue stale running claims (worker-restart safety), then
// run up to 5 due jobs. Bounded retries + dead-letter live in radiologyJobs;
// handlers are idempotent, so a crash between attempts never double-sends.
/**
 * Overnight AI + durable radiology drain. Must run even when ENABLE_SCHEDULERS
 * is unset. The NAS .env may set ENABLE_SCHEDULERS=1, but Compose only injects
 * keys listed in docker-compose.yml — a missed recreate leaves the flag off
 * inside care-api while HTTP enqueue still fills dicom_retry_queue.
 *
 * This consumer drains ONLY ai_shadow_pipeline (concurrency 1). Other radiology
 * job types stay behind ENABLE_SCHEDULERS so a restore-verify cannot occupy the
 * overnight tick. Duplicate registration is a no-op. Concurrent processes are
 * safe: claim uses FOR UPDATE SKIP LOCKED; in-process overlap is mutexed.
 */
export function startRadiologyJobConsumer(): void {
  if (radiologyJobConsumerStarted) return;
  radiologyJobConsumerStarted = true;
  markRadiologyJobConsumerRegistered();
  const run = () => {
    void fireOvernightAiTick().catch((err) => {
      console.error("[cron] overnight AI tick failed:", err);
    });
  };
  // First poll soon so diagnostics are not STOPPED for a full minute after boot,
  // and so we do not depend on node-cron timezone matching.
  setTimeout(run, 8_000).unref?.();
  overnightAiInterval = setInterval(run, 60_000);
  overnightAiInterval.unref?.();
  // Backup minute trigger (no timezone — * * * * * is TZ-independent).
  cron.schedule("* * * * *", async () => {
    try {
      await fireOvernightAiTick();
    } catch (err) {
      console.error("[cron] overnight AI cron tick failed:", err);
    }
  });
  scheduleAiSchedulerModes();
  console.log("[cron] overnight AI consumer registered (8s first poll, then every 60s; independent of ENABLE_SCHEDULERS)");
}

/**
 * Background text report composition — MUST run even when ENABLE_SCHEDULERS is
 * unset (same class of bootstrap gap as overnight AI). Drains ai_report_compose
 * only; never shares the overnight vision lane.
 */
export function startAiReportComposeJobConsumer(): void {
  if (aiReportComposeConsumerStarted) return;
  aiReportComposeConsumerStarted = true;
  // Re-entrancy guard: a cloud call can outlast the tick that started it, and two
  // overlapping ticks on one worker only mean the second one polls while the
  // first is still holding a job.
  let inFlight = false;
  const run = () => {
    if (inFlight) return;
    inFlight = true;
    fireAiReportComposeTick()
      .catch((err) => {
        console.error("[cron] ai report compose tick failed:", err);
      })
      .finally(() => {
        inFlight = false;
      });
  };
  setTimeout(run, 10_000).unref?.();
  // 20 s, not just the minute hand. The radiologist clicked "professionalise
  // this report" and is looking at a spinner: on a minute-only cron the request
  // could sit queued for 59 seconds before the model was even asked, which is
  // more latency than the slowest local model in this clinic adds to the answer.
  setInterval(run, 20_000).unref?.();
  cron.schedule("* * * * *", async () => {
    try {
      await fireAiReportComposeTick();
    } catch (err) {
      console.error("[cron] ai report compose cron tick failed:", err);
    }
  });
  console.log("[cron] ai report compose consumer registered (10s first poll, then every 20s; independent of ENABLE_SCHEDULERS)");
}

async function fireAiReportComposeTick(): Promise<void> {
  const { AI_REPORT_COMPOSE_JOB, reapStaleComposingJobs } = await import("./lib/reportComposer/jobService");
  const handler = RADIOLOGY_JOB_HANDLERS[AI_REPORT_COMPOSE_JOB];
  if (!handler) {
    console.error("[cron] ai_report_compose handler missing from RADIOLOGY_JOB_HANDLERS");
    return;
  }
  // B5: reap COMPOSING rows whose worker died between claim and settle before
  // claiming new work, so a crashed run surfaces as FAILED (and can be
  // regenerated) instead of promising a draft forever.
  await reapStaleComposingJobs();
  await runRadiologyJobTick(
    { [AI_REPORT_COMPOSE_JOB]: handler },
    {
      maxJobs: 2,
      concurrencyByType: { [AI_REPORT_COMPOSE_JOB]: 1 },
      workerId: `ai-report-compose-${process.pid}`,
    },
  );
}

/** Non-AI dicom_retry_queue types (restore-verify, redelivery, PACS). ENABLE_SCHEDULERS only. */
export function startOtherRadiologyJobConsumer(): void {
  if (otherRadiologyJobsStarted) return;
  otherRadiologyJobsStarted = true;
  cron.schedule("* * * * *", async () => {
    try {
      await fireOtherRadiologyJobTick();
    } catch (err) {
      console.error("[cron] other radiology job tick failed:", err);
    }
  });
}

function scheduleRadiologyJobs() {
  // Kept for tests that grep this name; overnight drain is startRadiologyJobConsumer.
  startRadiologyJobConsumer();
}

/** One overnight AI drain pass. Used by the 60s timer and POST /api/internal/cron/radiology-jobs. */
export async function fireRadiologyJobTick(opts: {
  canary?: boolean;
  jobId?: number;
} = {}): Promise<{
  requeuedStale: number;
  ran: Array<{ id: number; operationType: string; outcome: string }>;
  skipped?: string;
}> {
  return fireOvernightAiTick(opts);
}

/**
 * The re-entrancy latch is owned here, in a `finally` every exit passes
 * through. It used to sit inside the drain body, whose operator-paused and
 * fail-closed returns leave through a `try` that has only a `catch` — so the
 * flag stayed true for the life of the process, every later tick answered
 * "in_flight" before stamping the heartbeat, and a paused lane read as a dead
 * worker that un-pausing could not revive.
 */
export async function fireOvernightAiTick(opts: {
  canary?: boolean;
  jobId?: number;
} = {}): Promise<{
  requeuedStale: number;
  ran: Array<{ id: number; operationType: string; outcome: string }>;
  skipped?: string;
}> {
  if (overnightAiTickInFlight && opts.jobId == null) {
    return { requeuedStale: 0, ran: [], skipped: "in_flight" };
  }
  overnightAiTickInFlight = true;
  try {
    return await overnightAiTickOnce(opts);
  } finally {
    overnightAiTickInFlight = false;
  }
}

async function overnightAiTickOnce(opts: {
  canary?: boolean;
  jobId?: number;
}): Promise<{
  requeuedStale: number;
  ran: Array<{ id: number; operationType: string; outcome: string }>;
  skipped?: string;
}> {
  const peak = isClinicPeakHours();
  let aiMax = 1;
  let dueAi = 0;
  // Targeted canary (explicit jobId) is for ops/tests — run even during peak hold.
  const aiBlocked = peak && !(opts.canary === true && opts.jobId != null);
  recordRadiologyJobCronTick({
    peak,
    aiBlocked,
    dueAi: 0,
    ran: 0,
  });
  let claimWindow: OvernightClaimWindow | null = null;
  let opsForCounts: OvernightOpsControls | null = null;
  let ageForCounts: StudyAgeConfig = {};
  let opsLoadFailed = false;
  try {
    const { getOvernightVisionInferenceOptions } = await import("./lib/ai/overnightVisionConfig");
    const { getSchedulerConfig, getOvernightOpsControls } = await import("./lib/ai/clinicalConfigService");
    const { resolveOvernightClaimWindow } = await import("./lib/ai/overnightClaimWindow");
    const vision = await getOvernightVisionInferenceOptions();
    const sched = await getSchedulerConfig();
    if (vision.policy.overnightPaused && !(opts.canary === true && opts.jobId != null)) {
      recordRadiologyJobCronTick({
        peak,
        aiBlocked: true,
        dueAi: 0,
        ran: 0,
        skipped: "overnight_paused",
      });
      return { requeuedStale: 0, ran: [], skipped: "overnight_paused" };
    }
    aiMax = Math.max(1, Math.min(1, vision.concurrency, sched.maxConcurrentJobs));
    // Cutover auto-init happens in getOvernightOpsControls (first deploy of this feature).
    const ops = await getOvernightOpsControls();
    opsForCounts = ops;
    ageForCounts = {
      studyAgeWindow: sched.studyAgeWindow,
      studyAgeCustomFrom: sched.studyAgeCustomFrom,
      studyAgeCustomTo: sched.studyAgeCustomTo,
    };
    claimWindow = resolveOvernightClaimWindow({ ops, ...ageForCounts });
  } catch {
    opsLoadFailed = true;
  }
  // Fail-closed: unreadable overnight ops must NOT auto-claim (prefer HELD).
  // Explicit canary by jobId still allowed.
  if (opsLoadFailed && opts.jobId == null) {
    recordRadiologyJobCronTick({
      peak,
      aiBlocked: true,
      dueAi: 0,
      ran: 0,
      skipped: "ops_unreadable_fail_closed",
    });
    return { requeuedStale: 0, ran: [], skipped: "ops_unreadable_fail_closed" };
  }
  try {
    const { AI_SHADOW_PIPELINE_JOB } = await import("./lib/ai/shadowPipeline");
    // STARVED must use the count the DRAIN CAN CLAIM — legacy hold and the study-age
    // window both exclude rows, and raw backlog would paint held/out-of-window work
    // as if it were next in line.
    if (opsForCounts) {
      try {
        const { countLegacyBacklogHold } = await import("./lib/ai/legacyBacklogHold");
        const held = await countLegacyBacklogHold(opsForCounts, ageForCounts);
        dueAi = held.newEligible;
      } catch {
        dueAi = await countDueJobs(AI_SHADOW_PIPELINE_JOB);
      }
    } else {
      dueAi = await countDueJobs(AI_SHADOW_PIPELINE_JOB);
    }
    if (aiBlocked) {
      recordRadiologyJobCronTick({ peak, aiBlocked: true, dueAi, ran: 0, skipped: "peak_hold" });
      return { requeuedStale: 0, ran: [], skipped: "peak_hold" };
    }
    const handler = RADIOLOGY_JOB_HANDLERS[AI_SHADOW_PIPELINE_JOB];
    if (!handler) return { requeuedStale: 0, ran: [], skipped: "no_handler" };
    const result = await runRadiologyJobTick(
      { [AI_SHADOW_PIPELINE_JOB]: handler },
      {
        maxJobs: 1,
        concurrencyByType: { [AI_SHADOW_PIPELINE_JOB]: aiMax },
        claimStrategy: "overnight_ai",
        jobId: opts.jobId,
        preferNewest: opts.canary === true && opts.jobId == null,
        // Explicit jobId canary bypasses both gates inside claimNextJob.
        claimWindow: opts.jobId != null ? null : claimWindow,
        workerId: opts.canary ? `canary-${process.pid}` : `overnight-${process.pid}`,
      },
    );
    const aiRun = result.ran[0];
    recordRadiologyJobCronTick({
      peak,
      aiBlocked: false,
      dueAi,
      ran: result.ran.length,
      claimedJobId: aiRun?.id ?? null,
      claimedType: aiRun?.operationType ?? null,
      outcome: aiRun?.outcome ?? null,
    });
    if (result.ran.length > 0 || result.requeuedStale > 0) {
      console.log("[cron] overnight AI:", JSON.stringify(result));
    }
    return result;
  } catch (err) {
    recordRadiologyJobCronTick({
      peak,
      aiBlocked,
      dueAi,
      ran: 0,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

async function fireOtherRadiologyJobTick(): Promise<void> {
  const { AI_SHADOW_PIPELINE_JOB } = await import("./lib/ai/shadowPipeline");
  const { AI_REPORT_COMPOSE_JOB } = await import("./lib/reportComposer/jobService");
  const others: typeof RADIOLOGY_JOB_HANDLERS = {};
  for (const [k, h] of Object.entries(RADIOLOGY_JOB_HANDLERS)) {
    // Overnight vision + text compose have dedicated always-on consumers.
    if (k !== AI_SHADOW_PIPELINE_JOB && k !== AI_REPORT_COMPOSE_JOB) others[k] = h;
  }
  const peak = isClinicPeakHours();
  await runRadiologyJobTick(others, {
    maxJobs: peak ? 2 : 4,
    concurrencyByType: {
      ...(peak ? { [PACS_REARCHIVE_JOB]: 0 } : {}),
    },
    workerId: `radiology-other-${process.pid}`,
  });
}

// ── BEND-1: scheduled audit-chain verification (safe default cadence) ────────
// Daily windowed verification of the most recent slice; the result persists
// to radiology_ops_checks so health reports last-verified time + outcome.
// Detection only — a broken chain is NEVER resealed.
function scheduleAuditChainVerify() {
  cron.schedule("15 4 * * *", async () => {
    try {
      await runScheduledAuditChainVerification();
    } catch (err) {
      console.error("[cron] audit-chain verification failed:", err);
    }
  });
}

// ── Automated Backup Scheduler ────────────────────────────────────────────────────────
// Every minute, ask backup_jobs which occurrences are due. A run belongs to a scheduled
// OCCURRENCE (lib/backupSchedule.ts), not to the minute it happens to be polled in, and it is
// claimed in the ledger before the dump starts. Keywords DAILY, HOURLY, WEEKLY mean the
// expression they name; MANUAL and anything unparseable never fires.
function scheduleAutomatedBackups() {
  cron.schedule("* * * * *", async () => {
    try {
      await fireScheduledBackups();
    } catch (err) {
      console.error("[cron] Scheduled backup runner failed:", err);
    }
  });
  console.log("[cron] Automated backup scheduler started (checks every minute)");
}

// Restore-verification: prove backups are actually restorable, automatically.
// The engine (lib/restoreVerification) restores a real backup artifact into a
// throwaway DB and records the result to radiology_ops_checks. It existed but
// was never scheduled and had no trigger, so backups were never proven.
// HOW OFTEN it now runs is a setting — Settings → Backup, `restore_verify_schedule` — not a cron
// expression baked into the image; see fireRestoreVerificationTick below.
// Exported so it can be triggered externally via POST /api/internal/cron/
// restore-verification. Production does not set ENABLE_SCHEDULERS (see the gate
// in index.ts), so without an endpoint this safety job had NO reachable code
// path at all and backups were never proven restorable.

/**
 * The restore check is not a row in `backup_jobs`, but its failures belong in the same alert
 * thread as the backups it tests. It reports through the alert state machine (lib/backupAlerts) under
 * this reserved id so one incident produces one mail, a daily reminder while it stays broken, and a
 * recovery notice when a proof finally passes. `0` cannot collide: `backup_jobs.id` is an identity, so
 * it starts at 1.
 */
const RESTORE_VERIFICATION_ALERT_JOB_ID = 0;
const RESTORE_VERIFICATION_ALERT_JOB_NAME = "Restore verification";

export async function runRestoreVerificationJob(
  ranBy = "cron",
  cadence?: { occurrence?: Date | null; schedule?: string },
) {
  const { runRestoreVerification } = await import("./lib/restoreVerification");

  // Verify the artifact the scheduler ACTUALLY WROTE, not a fresh dump.
  //
  // This job used to call runRestoreVerification({ ranBy }) with no
  // backupPath. With no path, the engine takes its own fresh pg_dump into a
  // throwaway database and restores that — which proves pg_dump and psql work,
  // and nothing whatsoever about the files sitting on the NAS. The failure
  // email even said it "could not restore the latest backup", which was never
  // what it tested.
  //
  // That gap is exactly how months of DATA-ONLY fallback artifacts stayed
  // green: the artifacts were unrestorable, and the job that exists to catch
  // that never opened one. The engine already accepts a backupPath and already
  // knows how to decrypt every format the product has written (see
  // lib/backupCrypto.decryptBackupToSql) — it was simply never given one.
  //
  // Which artifact is a scope question, not a recency one: the scheduler writes
  // CONFIG dumps into the same log table, and they are newer than the nightly DB
  // dump. See lib/backupArtifact for the measured numbers.
  const artifact = await latestVerifiableBackupArtifact().catch(() => null);

  const r = await runRestoreVerification(
    artifact
      ? { ranBy, backupPath: artifact.path, sourceLabel: describeBackupArtifactSource(artifact) }
      : { ranBy, sourceLabel: describeBackupArtifactSource(null) },
  );

  const what = describeBackupArtifactSource(artifact);
  console.log(`[cron] Restore verification: ${r.ok ? "PASS" : "FAIL"} — verified ${what}`);

  // One line per step, so the mail says WHICH part failed rather than only that something did. A
  // decrypt step failing here is the same fault the backup run's round-trip is designed to catch at
  // write time, and it must reach the operator the same way a backup failure does.
  const stepText = (r.steps ?? []).map((s) => `${s.ok ? "ok" : "FAILED"} ${s.name}: ${s.detail}`).join("; ");

  // The weekly restore check used to mail through its own `sendAlertEmail` call: no dedup, no daily
  // reminder while it stayed broken, and no recovery notice when a proof finally passed. Reporting
  // through the same state machine the backup runner uses (PR #1137) makes this job's failures and
  // recoveries behave like every other backup alert — and it is the alert path the encryption
  // round-trip above already writes into.
  const { notifyBackupOutcome } = await import("./lib/backupAlerts");
  await notifyBackupOutcome({
    jobId: RESTORE_VERIFICATION_ALERT_JOB_ID,
    jobName: RESTORE_VERIFICATION_ALERT_JOB_NAME,
    outcome: r.ok ? "success" : "failure",
    detail: `${what}${stepText ? ` — ${stepText}` : ""}`,
    destination: artifact?.path ?? null,
    scheduleLabel: describeRestoreVerifyCadence(cadence?.schedule ?? RESTORE_VERIFY_SCHEDULE_DEFAULT),
    occurrence: cadence?.occurrence ?? new Date(),
    now: new Date(),
    // The alert layer never costs a run: this job has already recorded its result by now, and a
    // broken mailbox must not look like a broken restore.
  }).catch((err) => console.error("[cron] Restore-verification alert could not be reported:", err));

  if (!r.ok) {
    const failed = (r.steps ?? []).filter((s) => !s.ok);
    console.error(
      `[cron] Restore verification FAILED on ${what}: ${failed.map((s) => s.name).join(", ") || "no step reported a reason"}`,
    );
  } else if (!artifact) {
    // A pass that proved nothing about real backups must not read as a pass.
    console.warn(
      "[cron] Restore verification passed, but NO stored backup artifact existed to test — " +
      "this proves pg_dump/psql work, not that your backups are restorable.",
    );
  }
  return r;
}

/**
 * The restore-proof tick: ask the setting which occurrence is owed, claim it, then prove it.
 *
 * The cursor is a CLAIM written before the run, not a completion recorded after it. A proof takes
 * tens of minutes and `decideBackupRun` can only compare "last run" against the occurrence, so a
 * cursor that moved only when a proof finished let every tick during a live run start ANOTHER
 * restore beside it. That is the shape of the 2026-11-23 storm, where the reclaim window was
 * shorter than the run and the re-claims piled up until the box was swapping.
 *
 * Returns the decision, so a trigger from /api/internal/cron can say WHY nothing ran ("off",
 * "already-run", "outside-grace") instead of answering an empty 200.
 */
export async function fireRestoreVerificationTick(
  now: Date = new Date(),
  ranBy = "cron",
): Promise<{ ran: boolean; reason: string; occurrence: string | null }> {
  const { decideRestoreVerifyTick, claimRestoreVerifyOccurrence } =
    await import("./lib/restoreVerifySchedule");
  const tick = await decideRestoreVerifyTick(now);
  if (!tick.due || !tick.occurrence) {
    return {
      ran: false,
      reason: tick.reason,
      occurrence: tick.occurrence ? formatLocalMinute(tick.occurrence) : null,
    };
  }
  const occurrence = tick.occurrence;
  await claimRestoreVerifyOccurrence(occurrence, ranBy);
  await runRestoreVerificationJob(ranBy, { occurrence, schedule: tick.schedule });
  return { ran: true, reason: "due", occurrence: formatLocalMinute(occurrence) };
}

function scheduleRestoreVerification() {
  cron.schedule("* * * * *", async () => {
    try {
      const result = await fireRestoreVerificationTick();
      if (result.ran) console.log(`[cron] Restore-verification occurrence ${result.occurrence} claimed and run`);
    } catch (err) {
      console.error("[cron] Restore-verification tick failed:", err);
    }
  });
  console.log("[cron] Restore-verification scheduler started (checks every minute; cadence from Settings → Backup)");
}

// Dead-man switch: alert when there is NO recent successful backup — fires
// even if no backup job ran (down container / all-disabled schedule), which
// the per-job failure email cannot catch. Every 6 hours.
// Exported so it can be triggered externally via POST /api/internal/cron/
// backup-dead-man. This is the one alert designed to catch "no backup at all",
// so leaving it reachable only from the ENABLE_SCHEDULERS block (which
// production does not set) meant total backup failure was undetectable.
export async function runBackupDeadManCheck() {
  const { backupJobLogsTable, backupJobsTable } = await import("@workspace/db/schema");
  const { evaluateBackupFreshness, shouldAlertOnBackup } = await import("./lib/backupHealth");
  const { desc, eq } = await import("drizzle-orm");
  const [latest] = await db
    .select({ completedAt: backupJobLogsTable.completedAt })
    .from(backupJobLogsTable)
    .where(eq(backupJobLogsTable.status, "success"))
    .orderBy(desc(backupJobLogsTable.completedAt))
    .limit(1);
  const thresholdHours = Number(process.env["BACKUP_DEADMAN_MAX_AGE_HOURS"] || 26);
  const freshness = evaluateBackupFreshness(latest?.completedAt ?? null, new Date(), thresholdHours);
  let alerted = false;
  if (shouldAlertOnBackup(freshness)) {
    const { sendAlertEmail } = await import("./email");
    const detail = freshness.status === "never"
      ? "No successful backup has ever been recorded."
      : `The last successful backup was ${freshness.ageHours.toFixed(1)}h ago (threshold ${thresholdHours}h).`;
    await sendAlertEmail({
      subject: "🛑 CARE backups have stopped",
      html: `<p><b>Backup dead-man alert.</b> ${detail}</p><p>Check the backup scheduler, the container, and the /app/data volume.</p>`,
    });
    alerted = true;
    console.warn(`[cron] Backup dead-man alert sent: ${freshness.status}`);
  }
  // Per-job overdue alerts, on the same tick.
  //
  // The dead-man above is an aggregate: "has any successful backup happened recently". With several
  // jobs configured, three healthy ones keep it green while the fourth has produced nothing for
  // days — and a job whose schedule text this runner cannot honour never becomes due at all, so it
  // writes no row and cannot fail. Both cases are silent from the aggregate's point of view. This
  // asks each enabled job separately, through the same occurrence rule PR #1133 uses, and alerts
  // once per occurrence with the 24 h reminder cadence, not once per tick.
  let overdue: { checked: number; sent: number; suppressed: number } | null = null;
  try {
    const { alertOnOverdueBackupJobs } = await import("./lib/backupAlerts");
    const jobRows = await db
      .select({
        id: backupJobsTable.id,
        jobName: backupJobsTable.jobName,
        schedule: backupJobsTable.schedule,
        lastRunAt: backupJobsTable.lastRunAt,
        destinationPath: backupJobsTable.destinationPath,
        isEnabled: backupJobsTable.isEnabled,
      })
      .from(backupJobsTable)
      .where(eq(backupJobsTable.isEnabled, true));
    overdue = await alertOnOverdueBackupJobs(jobRows, new Date());
    if (overdue.checked > 0) {
      console.warn(`[cron] Backup overdue check: ${overdue.checked} job(s) behind schedule, ${overdue.sent} alert(s) sent, ${overdue.suppressed} already reported.`);
    }
  } catch (err) {
    // An overdue-check failure must not swallow the dead-man alert that already went out, and must
    // not make the internal-cron endpoint report the tick as broken.
    console.error("[cron] Per-job backup overdue check failed:", err);
  }
  // BackupFreshness is a discriminated union — "never" carries no ageHours.
  return {
    status: freshness.status,
    ageHours: freshness.status === "never" ? null : freshness.ageHours,
    thresholdHours,
    alerted,
    overdue,
  };
}

function scheduleBackupDeadMan() {
  cron.schedule("7 */6 * * *", async () => {
    try {
      await runBackupDeadManCheck();
    } catch (err) {
      console.error("[cron] Backup dead-man check failed:", err);
    }
  });
  console.log("[cron] Backup dead-man scheduler started (every 6h)");
}

/** What actually asked the runner to look at the schedule. Recorded on every log row, because
 *  both triggers write the same ledger and "Triggered by cron scheduler" was untrue of one of them. */
export type BackupTrigger = "cron" | "internal-cron";

/**
 * Session advisory lock key, per job. The in-process minute tick and
 * `POST /api/internal/cron/scheduled-backups` (the path production uses, since it does not set
 * ENABLE_SCHEDULERS) both evaluate the same schedule; without a shared key they can each answer
 * "due" and each dump ~810 MB onto the volume that holds the live database. Same idiom as the
 * emergency master push (lib/emergencyNasClient.ts:99), so this product has one way to lock.
 */
function backupJobLockKey(jobId: number): string {
  return `care:backup-job:${jobId}`;
}

/**
 * One edge of the backup-time census, as `censusSql()` selects it.
 *
 * The SQL and the judged table list are taken from the verifier's own module, so there
 * is one definition of "census" in this product — a producer and a consumer that drifted
 * apart would each be happy and the artifact would prove nothing.
 *
 * Throws with the database's own words: the caller decides what to do with a census
 * that could not be taken, and a swallowed error is how a sidecar starts claiming a
 * bracket it never measured.
 */
async function takeBackupCensusEdge(): Promise<RawCensusRow[]> {
  const res = await db.execute<Record<string, string>>(sql.raw(censusSql(RESTORE_CORE_TABLES)));
  const rows = (res as unknown as { rows?: RawCensusRow[] }).rows ?? (res as unknown as RawCensusRow[]);
  return Array.isArray(rows) ? rows : [];
}

/**
 * Which database this job dumped, and what server it was on — the two facts that let an
 * operator tell a right-database artifact from a plausible-looking wrong one. Best effort:
 * a sidecar that omits them is audited as "no source_database recorded", which is the
 * truth, whereas guessing from `DATABASE_URL` would put a connection string's contents
 * into a file that gets pasted into tickets.
 */
async function readBackupSourceIdentity(): Promise<{ sourceDatabase: string | null; serverVersion: string | null }> {
  try {
    const res = await db.execute<Record<string, string>>(
      sql.raw("SELECT current_database() AS source_database, current_setting('server_version') AS server_version"),
    );
    const rows = (res as unknown as { rows?: Array<Record<string, string>> }).rows
      ?? (res as unknown as Array<Record<string, string>>);
    const row = Array.isArray(rows) ? rows[0] : undefined;
    return { sourceDatabase: row?.source_database ?? null, serverVersion: row?.server_version ?? null };
  } catch {
    return { sourceDatabase: null, serverVersion: null };
  }
}

export async function fireScheduledBackups(source: BackupTrigger = "cron"): Promise<void> {
  const { backupJobsTable, backupJobLogsTable } = await import("@workspace/db/schema");
  // Failure alerts used to call `sendBackupFailureEmail()` directly on every failed run. With the
  // schedule defect that fired a nightly job hourly (PR #1133), one broken job produced one e-mail
  // an hour, and nothing ever said the job was healthy again. `notifyBackupOutcome` keeps the same
  // SMTP setup but remembers what it already told the clinic: first failure now, a reminder after
  // 24 h, one confirmation on recovery. See lib/backupAlerts.ts.
  const { notifyBackupOutcome } = await import("./lib/backupAlerts");
  const now = new Date();

  const jobs = await db
    .select()
    .from(backupJobsTable)
    .where(eq(backupJobsTable.isEnabled, true));

  // An alert must never change what the ledger says about a run. This sits inside the per-job try,
  // so a rejected send that escaped would drop a completed backup into the catch below and rewrite
  // it as "failed" — the clinic would then have no artifact recorded and an inbox full of the
  // opposite. `notifyBackupOutcome` already swallows transport errors; this is the second wall.
  async function reportBackupOutcome(params: Parameters<typeof notifyBackupOutcome>[0]): Promise<void> {
    try {
      await notifyBackupOutcome(params);
    } catch (err) {
      console.error(`[cron] Backup alert path failed for job #${params.jobId} — the backup result itself is unaffected:`, err);
    }
  }

  for (const job of jobs) {
    // The schedule decides, in full: minute AND hour AND day-of-month AND month AND day-of-week.
    // This used to read only the first field, so `0 2 * * *` matched minute 0 of every hour and a
    // nightly backup ran 24 times a day. See lib/backupSchedule.ts for the rule and its tests.
    const cheap = decideBackupRun({
      schedule: job.schedule,
      lastRunAt: job.lastRunAt ? new Date(job.lastRunAt) : null,
      now,
    });
    if (cheap.reason === "invalid") {
      // A schedule this runner cannot honour must not look like a backup that is merely quiet.
      // The Backups UI's "Custom cron…" option stores the literal string CUSTOM, which used to
      // match nothing and say nothing.
      console.warn(
        `[cron] Backup job #${job.id} (${job.jobName}) has an unusable schedule ${JSON.stringify(job.schedule)} — ` +
          "it will not run until it is set to a valid cron expression or back to MANUAL.",
      );
      continue;
    }
    if (!cheap.due || !cheap.occurrence) continue;
    const occurrence = cheap.occurrence;

    // Lock first, then look. The gap between "is it due?" and "record that I am running it" is
    // precisely where two triggers both answer yes.
    const client = await pool.connect();
    let locked = false;
    try {
      const lockResult = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
        [backupJobLockKey(job.id)],
      );
      locked = !!lockResult.rows[0]?.locked;
      if (!locked) {
        console.warn(
          `[cron] Backup job #${job.id} (${job.jobName}) is already being run by another process — skipped this trigger.`,
        );
        continue;
      }

      // A row still "running" while we hold the lock cannot belong to a live run: whoever opened
      // it died. Left open, the ledger reads as a backup that has been running for days.
      await db
        .update(backupJobLogsTable)
        .set({
          status: "failed",
          completedAt: new Date(),
          errorMessage: "Run interrupted before it finished — no process holds this job's lock, so this row cannot be live.",
        })
        .where(and(
          eq(backupJobLogsTable.jobId, job.id),
          eq(backupJobLogsTable.status, "running"),
        ));

      // An occurrence runs once. `last_run_at` is a cursor a crashed run never wrote, so the
      // ledger is the claim of record and survives a restart between the two writes.
      const claims = await db
        .select({ id: backupJobLogsTable.id })
        .from(backupJobLogsTable)
        .where(and(
          eq(backupJobLogsTable.jobId, job.id),
          gte(backupJobLogsTable.startedAt, occurrence),
        ));
      if (claims.length > 0) continue;

      const startedAt = new Date();
      const [logRow] = await db.insert(backupJobLogsTable).values({
        jobId: job.id,
        status: "running",
        startedAt,
        notes: `Triggered by ${source}; scheduled ${formatLocalMinute(occurrence)}`,
      }).returning();

      let rowCount: number | null = 0;
      let sizeBytes = 0;
      let filePath: string | null = null;
      let notes = "";
      let checksum: string | null = null;
      let encrypted = false;
      // True only when the artifact written this run was decrypted back and hashed to the dump's
      // own digest. `encrypted` says openssl was called; this says there is a backup.
      let decryptProven = false;
      // Set when the encrypted artifact fails its round-trip proof. It stops the plaintext dump
      // being deleted: an unproven ciphertext plus no plaintext is strictly worse than an
      // unproven ciphertext and a dump the operator can still work from.
      let keepPlaintextDump = false;

      try {
        if (job.backupType === "DB" || job.backupType === "FULL" || job.backupType === "CONFIG") {
          // Master-data backup via pg_dump (Ticket E0.1 / CRIT-1 fix).
          //
          // Previously this ran SELECT * FROM ${table} LIMIT 5000 per table
          // with no pagination — any table over 5000 rows was silently
          // truncated, and the job was unconditionally marked "success"
          // regardless. pg_dump has no row cap, and DB/FULL omit a table
          // allowlist entirely (a full dump — no list to fall out of sync
          // with schema changes, unlike the old hardcoded table arrays, one
          // of which had already drifted and was missing patient_reports).
          // CONFIG stays scoped to a few small config tables via --table
          // filtering. exportDatabaseSql/exportDatabaseSqlFallback (see
          // backupReplication.ts) only resolve once the export is verified
          // complete — a failed or truncated pg_dump run rejects instead of
          // silently resolving, so it lands in the catch block below and is
          // correctly recorded as "failed", never "success".
          const scopedTables: Record<string, string[] | undefined> = {
            CONFIG: CONFIG_BACKUP_TABLES,
            DB: undefined,
            FULL: undefined,
          };
          const tableFilter = scopedTables[job.backupType];

          // The census brackets the dump, so it is worth taking only for a scope that
          // contains the clinical tables the restore proof judges. A CONFIG artifact
          // carrying a census of `patient_reports` would be a claim about rows it does
          // not hold, which is worse than carrying no claim.
          const bracketsCensus = RESTORE_VERIFIABLE_BACKUP_TYPES.includes(job.backupType);
          let censusBefore: RawCensusRow[] | null = null;
          let censusAfter: RawCensusRow[] | null = null;
          let censusBeforeError: string | null = null;
          let censusAfterError: string | null = null;

          // The near edge, before pg_dump opens. A census taken after the dump is a
          // description of the database as it is now, which is the argument the live
          // high-water bound already makes — the bracket only has force because each
          // number was recorded at the instant it applies to.
          if (bracketsCensus) {
            try {
              censusBefore = await takeBackupCensusEdge();
            } catch (censusErr) {
              // A census that cannot be taken must never cost the clinic its backup.
              censusBeforeError = censusErr instanceof Error ? censusErr.message : String(censusErr);
              console.warn(`[cron] backup job #${job.id}: pre-dump census failed, the artifact will carry no bracket`, censusBeforeError);
            }
          }

          // Which exporter actually produced the artifact is recorded below. The
          // two are NOT interchangeable for disaster recovery: pg_dump is
          // schema-complete, the fallback emits TRUNCATE + INSERT only (see its
          // own "-- WARNING: DATA ONLY" header) and can restore only into a
          // database whose schema already exists. Without this being written
          // down, a run that quietly fell through to the fallback was
          // indistinguishable from a real one — same "success" row, same
          // SHA-256, same green dead-man check — and the difference only
          // surfaced during an actual restore, which is the worst possible time
          // to discover it.
          let dump: { filePath: string; sizeBytes: number; rowCount: number | null };
          let usedPgDump = true;
          try {
            dump = await exportDatabaseSql(tableFilter);
          } catch (pgDumpErr) {
            console.warn(`[cron] pg_dump unavailable for backup job #${job.id}, using fallback exporter:`, pgDumpErr);
            usedPgDump = false;
            dump = await exportDatabaseSqlFallback(tableFilter);
          }

          // The far edge, taken here rather than after encryption on purpose: every
          // second between the dump finishing and this query running is a second the
          // clinic kept writing into, and a wide bracket is a census that proves less.
          // (Same reasoning, same wording, in scripts/synology-nas-backup.sh.)
          if (bracketsCensus && !censusBeforeError) {
            try {
              censusAfter = await takeBackupCensusEdge();
            } catch (censusErr) {
              censusAfterError = censusErr instanceof Error ? censusErr.message : String(censusErr);
              console.warn(`[cron] backup job #${job.id}: post-dump census failed, the artifact will carry no bracket`, censusAfterError);
            }
          }

          sizeBytes = dump.sizeBytes;
          rowCount = dump.rowCount;

          // A scheduled backup with nowhere to go is not a backup. This used to
          // encrypt the dump into a local variable, throw it away, and record
          // SUCCESS with notes reading "In-memory backup" and filePath null —
          // a permanently green job that never persisted a single byte. The
          // misconfiguration is now surfaced instead of hidden.
          if (!job.destinationPath) {
            await fsp.unlink(dump.filePath).catch(() => {});
            throw new Error(
              "No destinationPath configured — nothing was persisted, so this is not a usable backup. " +
              "Set a destination path (e.g. a Synology/NAS mount) on the backup job.",
            );
          }

          // Encrypt to the SAME openssl format scripts/synology-restore.sh and
          // restoreVerification.ts already understand (see lib/backupCrypto.ts).
          // The previous scheme (AES-256-GCM keyed on SESSION_SECRET via
          // encryptBackup) had NO decryptor wired anywhere in the product, so
          // every file it produced was unrestorable. File→file also keeps a
          // multi-GB dump out of the Node heap, which readFileSync(…, "utf-8")
          // could not.
          const key = resolveBackupPassphrase();
          if (!key) {
            await fsp.unlink(dump.filePath).catch(() => {});
            throw new Error("Neither BACKUP_PASSPHRASE nor SESSION_SECRET is set — refusing to write an unencrypted backup.");
          }

          try {
            require("fs").mkdirSync(job.destinationPath, { recursive: true });
            const dest = `${job.destinationPath}/backup_${job.jobName}_${new Date().toISOString().replace(/[:.]/g, "-")}.sql.enc`;

            // Digest the dump as it was written, BEFORE encrypting it. This is the value the
            // round-trip below compares against, and it is the only way to answer "did the
            // artifact survive being turned into ciphertext" rather than merely "did openssl
            // return without complaining". Streamed, because a clinic dump is hundreds of MB and
            // a backup job must not hold one in memory on a 16 GB box with two disks.
            const dumpDigest = await sha256File(dump.filePath);

            const encResult = await encryptBackupFile(dump.filePath, dest, key);
            encrypted = true;
            filePath = dest;

            // Prove the artifact actually opens, before anything is recorded as a backup.
            //
            // This is the check the two shell writers have done since #1023 and the scheduler has
            // never done. It matters more than it looks: AES-CBC carries no integrity tag, so
            // `encryptBackupFile` returning successfully says only that openssl wrote a file whose
            // length is a multiple of the block size. A wrong passphrase in the decrypt half of
            // this pair exits 0 about 1 time in 256 and hands back garbage; a truncated artifact
            // can too. Both used to be recorded as `status="success", encrypted=true`, and the
            // clinic found out at restore time — the one moment there is no second chance at.
            const proof = await verifyBackupRoundTrip({
              cipherPath: dest,
              expectedPlaintextSha256: dumpDigest.hex,
              plaintextBytes: dumpDigest.bytes,
              key,
            });
            if (!proof.ok) {
              // Keep the cleartext dump (deleting the copy the run already read would turn "the
              // backup is unproven" into "the data is gone"), but park it OUTSIDE the directory the
              // Backup & Replication page lists and downloads from. `rename` rather than copy:
              // this runs at 20:00 on a volume that has already been reported close to full, and a
              // copy would momentarily need two dumps of space. EXDEV falls back to copy+unlink.
              let parkedPath = dump.filePath;
              let parked = false;
              try {
                const target = nodePath.join(unprovenDumpDir(), nodePath.basename(dump.filePath));
                try {
                  await fsp.rename(dump.filePath, target);
                } catch (renameErr: unknown) {
                  if ((renameErr as NodeJS.ErrnoException).code !== "EXDEV") throw renameErr;
                  await fsp.copyFile(dump.filePath, target);
                  await fsp.unlink(dump.filePath);
                }
                await fsp.chmod(target, PRIVATE_FILE_MODE).catch(() => {});
                parkedPath = target;
                parked = true;
              } catch {
                // Leave it where it is. It is at least owner-only (see PRIVATE_FILE_MODE).
                keepPlaintextDump = true;
              }
              throw new Error(
                `Encryption verification FAILED (reason=${proof.reason}) — ${proof.detail} ` +
                `The artifact ${dest} has NOT been proven restorable, so this run is recorded as a failure, not a backup. ` +
                `The unencrypted dump ${parked ? `was moved to ${parkedPath} (a directory the Backup & Replication page cannot list or download)` : `was left at ${parkedPath}`} ` +
                "instead of being deleted, so this can be retried without re-dumping the database — delete it once the passphrase or the destination is fixed.",
              );
            }

            // Ticket E0.1d — SHA-256 over the encrypted artifact exactly as it sits on disk, so
            // verifyBackupChecksum() later detects at-rest corruption of the real file. The
            // round-trip above proves the artifact OPENS; this proves it has not since CHANGED.
            // They are different claims and the page needs both, so both are recorded.
            const artifactDigest = await sha256File(dest);
            checksum = artifactDigest.hex;
            decryptProven = true;
            notes = `Backup saved to ${dest} (dump ${(dumpDigest.bytes / 1024 / 1024).toFixed(2)} MB, encrypted ${(artifactDigest.bytes / 1024 / 1024).toFixed(2)} MB, ` +
              `${encResult.format}, key=${encResult.keySource}, exporter=${usedPgDump ? "pg_dump" : "fallback"}, SHA-256: ${checksum}). ` +
              `Restore with: scripts/synology-restore.sh, or the Backup & Replication page. ` +
              // Machine-readable proof the Backup & Replication page reads (lib/backupJobEvidence.ts).
              // Without this marker the page must say the artifact was never decrypt-verified, so a
              // run that only *reported* encryption can no longer light the card up green.
              formatBackupRunProof({
                version: 1,
                plaintextSha256: dumpDigest.hex,
                artifactSha256: artifactDigest.hex,
                plaintextBytes: dumpDigest.bytes,
                decryptedBytes: proof.decryptedBytes,
                keySource: proof.keySource,
                outcome: "verified",
              });
            if (!usedPgDump) {
              notes += " WARNING: pg_dump was unavailable, so this artifact is DATA ONLY (TRUNCATE + INSERT, no CREATE TABLE/INDEX). " +
                "It can only be restored into a database whose schema already exists — run migrations first. " +
                "Install the postgresql-client package in the api image to get schema-complete backups.";
            }

            // The sidecar, written last and only for a published artifact, so a file can never
            // arrive with evidence beside it that describes a different run.
            //
            // This is the half of the restore proof the scheduler used to withhold. The nightly
            // check opens the newest DB/FULL artifact in backup_job_logs — a file this job wrote —
            // and graded it `unverified` for completeness because only
            // scripts/synology-nas-backup.sh produced a census. The evidence has to come from the
            // producer that is actually running.
            if (bracketsCensus) {
              const bracket = buildCensusBracket({
                tables: RESTORE_CORE_TABLES,
                before: censusBefore,
                after: censusAfter,
                beforeError: censusBeforeError,
                afterError: censusAfterError,
              });
              const metaPath = backupMetaPath(dest);
              const source = await readBackupSourceIdentity();
              let sidecarWritten = false;
              try {
                const partial = `${metaPath}.partial`;
                await fsp.writeFile(partial, buildBackupMeta({
                  artifact: nodePath.basename(dest),
                  createdUtc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
                  sourceDatabase: source.sourceDatabase,
                  serverVersion: source.serverVersion,
                  exporter: usedPgDump ? "pg_dump" : "fallback",
                  schemaComplete: usedPgDump,
                  bytes: artifactDigest.bytes,
                  encrypted: "yes",
                  sha256Artifact: artifactDigest.hex,
                  bracket,
                }), { mode: PRIVATE_FILE_MODE });
                await fsp.chmod(partial, PRIVATE_FILE_MODE).catch(() => {});
                await fsp.rename(partial, metaPath);
                sidecarWritten = true;
              } catch (metaErr) {
                // Never fail a backup over its paperwork — the artifact on disk is proven and
                // must still be recorded as a success. But say so in the row the operator reads,
                // rather than leaving a census-free artifact that looks like it was never meant
                // to have a census.
                console.warn(`[cron] backup job #${job.id}: could not write ${metaPath}`, metaErr);
                notes += ` WARNING: the .meta sidecar could not be written (${metaErr instanceof Error ? metaErr.message : String(metaErr)}), ` +
                  "so this artifact carries no backup-time census.";
              }
              if (sidecarWritten) {
                notes += bracket.lines.length
                  ? ` Census: ${bracket.tables.length} table(s) bracketed at dump time.`
                  : ` Census: none (${bracket.error}).`;
              }
            }
          } finally {
            // The unencrypted intermediate dump must not linger on disk — except when the artifact
            // failed its round-trip proof, because deleting the last good copy of the data would
            // turn "the backup is unproven" into "the data is gone".
            if (!keepPlaintextDump) await fsp.unlink(dump.filePath).catch(() => {});
          }
        } else {
          // Never record an unimplemented type as a completed backup.
          throw new Error(
            `Backup type "${job.backupType}" is not implemented in the scheduler — no backup was produced. ` +
            "Use DB, FULL or CONFIG for scheduled jobs.",
          );
        }

        // Retention cleanup: purge old backups from destination path
        if (job.destinationPath && job.retentionDays && job.retentionDays > 0) {
          try {
            const fs = require("fs");
            const path = require("path");
            const files = fs.readdirSync(job.destinationPath).filter((f: string) => f.startsWith("backup_" + job.jobName));
            const cutoff = Date.now() - job.retentionDays * 24 * 60 * 60 * 1000;
            let removed = 0;
            for (const f of files) {
              const stat = fs.statSync(path.join(job.destinationPath, f));
              if (stat.mtimeMs < cutoff) {
                fs.unlinkSync(path.join(job.destinationPath, f));
                removed++;
              }
            }
            if (removed > 0) notes += `; Purged ${removed} old backup(s)`;
          } catch { /* ignore cleanup errors */ }
        }

        await db.update(backupJobLogsTable).set({
          status: "success",
          completedAt: new Date(),
          rowCount,
          sizeBytes,
          filePath,
          notes,
          encrypted,
          checksum,
        }).where(eq(backupJobLogsTable.id, logRow?.id ?? 0));

        await db.update(backupJobsTable).set({
          lastRunAt: occurrence,
          lastStatus: "success",
          lastError: null,
        }).where(eq(backupJobsTable.id, job.id));

        console.log(`[cron] Backup job #${job.id} (${job.jobName}) completed: ${notes}`);

        // The recovery notice. Sent only when an alert was outstanding for this job (see
        // decideBackupAlert), so a healthy schedule produces no mail at all. The detail states what
        // the run actually proved about the artifact — a path that was written, read back and
        // hashed — rather than asserting success because the code reached this line.
        await reportBackupOutcome({
          jobId: job.id,
          jobName: job.jobName,
          outcome: "success",
          detail: `${filePath} written${encrypted ? " encrypted" : " UNENCRYPTED"}, checksum ${checksum ? "recorded" : "NOT recorded"}, ` +
            // The recovery mail must not claim more than the run proved. "encrypted" alone used to
            // mean "openssl was called"; this says whether the artifact was opened again and found
            // to be the bytes that were archived.
            `decrypt-verified ${decryptProven ? "yes (the artifact re-reads to the dump's own SHA-256)" : "NO — never opened after encryption"}`,
          destination: job.destinationPath,
          scheduleLabel: describeSchedule(job.schedule) ?? job.schedule ?? "",
          occurrence,
          now: new Date(),
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Unknown error";
        await db.update(backupJobLogsTable).set({
          status: "failed",
          completedAt: new Date(),
          errorMessage: msg,
          notes: notes || msg,
          // The real value, not a literal. This used to record `encrypted: true` for every failed
          // run, including the ones that failed before any encryption happened (no destination, no
          // passphrase), so the ledger asserted a property of a file it never wrote.
          encrypted,
        }).where(eq(backupJobLogsTable.id, logRow?.id ?? 0));

        await db.update(backupJobsTable).set({
          lastRunAt: occurrence,
          lastStatus: "failed",
          lastError: msg,
        }).where(eq(backupJobsTable.id, job.id));

        console.error(`[cron] Backup job #${job.id} (${job.jobName}) failed: ${msg}`);
        await reportBackupOutcome({
          jobId: job.id,
          jobName: job.jobName,
          outcome: "failure",
          detail: msg,
          destination: job.destinationPath,
          scheduleLabel: describeSchedule(job.schedule) ?? job.schedule ?? "",
          occurrence,
          now: new Date(),
        });
      }
    } finally {
      if (locked) {
        await client
          .query("SELECT pg_advisory_unlock(hashtext($1))", [backupJobLockKey(job.id)])
          .catch(() => undefined);
      }
      client.release();
    }
  }
}

// ── Session idle sweep ──────────────────────────────────────────────────────────────────────────────
// Every 5 minutes: delete staff sessions whose last_activity_at is older than
// the configured idle timeout. Patient sessions are also swept but only with
// a generous 24-hour blanket timeout (they don't have last_activity_at tracking).
function scheduleSessionIdleSweep() {
  cron.schedule("*/5 * * * *", async () => {
    try {
      const { portalSessionsTable, clinicSettingsTable } = await import("@workspace/db/schema");
      const { sql } = await import("drizzle-orm");
      const [cfg] = await db.select({ idleMinutes: clinicSettingsTable.sessionIdleTimeoutMinutes }).from(clinicSettingsTable).limit(1);
      const idleMinutes = cfg?.idleMinutes ?? 30;
      if (idleMinutes <= 0) return;

      const result = await db.delete(portalSessionsTable).where(
        and(
          eq(portalSessionsTable.scope, "staff"),
          // Multiply a bound integer by a constant interval rather than
          // interpolating into the literal. In a Drizzle sql`` template an
          // interpolated value becomes a BOUND PARAMETER, so the previous
          // `INTERVAL '${idleMinutes} minutes'` rendered as
          // `INTERVAL '$1 minutes'` — the placeholder trapped inside the
          // quoted literal, where Postgres does not treat it as a placeholder
          // at all. The statement declared zero parameters while one was
          // supplied, so every run was rejected and swallowed by the catch
          // below. This sweep had never deleted a row.
          sql`${portalSessionsTable.lastActivityAt} < NOW() - (${idleMinutes}::int * INTERVAL '1 minute')`,
        ),
      );
      if (result.rowCount && result.rowCount > 0) {
        console.log(`[cron] Session sweep: invalidated ${result.rowCount} idle staff session(s)`);
      }
    } catch (err) {
      console.error("[cron] Session idle sweep failed:", err);
    }
  });
  console.log("[cron] Session idle sweep started (runs every 5 minutes)");
}

// ── Audit Log Retention & Archival ────────────────────────────────────────────────────────────
// Daily at 03:00: purge audit logs older than 2 years (730 days). Before
// deleting, archive them to a compressed JSON file with SHA-256 checksum so
// tampering is detectable.  Only the most recent 730 days are kept in the
// primary table for fast queries; older records are in cold storage files.
function scheduleAuditLogPurge() {
  cron.schedule("0 3 * * *", async () => {
    try {
      const { auditLogsTable } = await import("@workspace/db/schema");
      const { lte, inArray, asc } = await import("drizzle-orm");
      const fs = require("fs");
      const path = require("path");
      const crypto = require("crypto");
      const zlib = require("zlib");

      const RETENTION_DAYS = 730; // 2 years kept hot; older records live in cold archive files
      const BATCH = 5000;
      // The archive is the only remaining copy of these rows once they are deleted,
      // so it must land on a mount. It used to resolve to <cwd>/data/archives, which
      // is inside the container's writable layer and is destroyed by the next recreate.
      const archive = resolveClinicalArchiveDir({ subdir: "audit-logs" });
      if (archive.enforceDurability && !archive.durable) {
        console.error(
          `[cron] Audit log purge refused: ${archive.dir} is ${archive.detail}. No rows were deleted.`,
        );
        return;
      }
      const archiveDir = archive.dir;
      fs.mkdirSync(archiveDir, { recursive: true });

      const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);

      // Gate G2 — archive-before-purge, with NO unarchived deletes.
      // Prior bug: archived at most 5,000 rows but then deleted EVERY row <= cutoff,
      // silently destroying the unarchived remainder on any backlog > 5,000.
      // Now we page through the backlog and delete ONLY the exact ids we have
      // durably written to a checksummed archive file in this iteration.
      let totalArchived = 0;
      for (;;) {
        const batch = await db
          .select()
          .from(auditLogsTable)
          .where(lte(auditLogsTable.createdAt, cutoff))
          .orderBy(asc(auditLogsTable.id))
          .limit(BATCH);
        if (batch.length === 0) break;

        const archiveName = `audit_archive_${cutoff.toISOString().slice(0, 10)}_${Date.now()}_${totalArchived}.json.gz`;
        const archivePath = path.join(archiveDir, archiveName);
        const payload = JSON.stringify({
          archivedAt: new Date().toISOString(),
          retentionDays: RETENTION_DAYS,
          count: batch.length,
          logs: batch,
        });
        const compressed = zlib.gzipSync(payload);
        // Write the archive + its checksum BEFORE deleting anything.
        fs.writeFileSync(archivePath, compressed);
        const checksum = crypto.createHash("sha256").update(compressed).digest("hex");
        fs.writeFileSync(`${archivePath}.sha256`, checksum);

        const ids = batch.map((r: { id: number }) => r.id);
        await db.delete(auditLogsTable).where(inArray(auditLogsTable.id, ids));
        totalArchived += batch.length;
        console.log(`[cron] Audit log archive batch: ${batch.length} rows → ${archiveName} (SHA-256 ${checksum.slice(0, 16)}...)`);
        if (batch.length < BATCH) break;
      }

      if (totalArchived === 0) return;
      console.log(`[cron] Audit log retention complete: ${totalArchived} rows archived + purged (archive-before-purge, no unarchived deletes).`);
    } catch (err) {
      console.error("[cron] Audit log purge/archive failed:", err);
    }
  });
  console.log("[cron] Audit log retention purge started (runs daily at 03:00, keeps 2 years)");
}

// ─────────────────────────────────────────────────────────────────────────────
// Monthly Money-Trail Audit auto-run
// Fires at 06:00 on the 1st of every month. Snapshots the previous calendar
// month's Books-Sanity report into audit_runs (source="cron", completedAt=null
// so it shows as "auto-run, awaiting review"), then emails the headline +
// anomaly summary to the configured admin email.
// ─────────────────────────────────────────────────────────────────────────────

function scheduleMonthlyAudit() {
  cron.schedule("* * * * *", async () => {
    try {
      const now = new Date();
      if (now.getDate() !== 1) return;
      if (now.getHours() !== 6 || now.getMinutes() !== 0) return;

      const key = `monthly-audit-${now.toISOString().slice(0, 10)}`;
      if (firedToday.has(key)) return;
      firedToday.add(key);

      await fireMonthlyAudit(now);
    } catch (err) {
      console.error("[cron] monthly audit check failed:", err);
    }
  });

  console.log("[cron] Monthly money-trail audit scheduler started (fires at 06:00 on day 1 of each month)");
}

function pad2(n: number) { return String(n).padStart(2, "0"); }

export async function fireMonthlyAudit(now: Date): Promise<void> {
  // Previous calendar month: from = first day of prev month, to = last day of prev month
  const prevMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0);  // day 0 of this month = last of prev
  const prevMonthStart = new Date(prevMonthEnd.getFullYear(), prevMonthEnd.getMonth(), 1);
  const from = `${prevMonthStart.getFullYear()}-${pad2(prevMonthStart.getMonth() + 1)}-${pad2(prevMonthStart.getDate())}`;
  const to = `${prevMonthEnd.getFullYear()}-${pad2(prevMonthEnd.getMonth() + 1)}-${pad2(prevMonthEnd.getDate())}`;

  console.log(`[cron] Running monthly money-trail audit for ${from} → ${to}`);

  // Restart-safe dedupe: if a cron-source audit already exists for this exact
  // period (e.g. process restarted between 06:00 and the next-month boundary),
  // skip the run rather than inserting a duplicate.
  const existing = await db.select({ id: auditRunsTable.id }).from(auditRunsTable)
    .where(and(eq(auditRunsTable.source, "cron"), eq(auditRunsTable.periodFrom, from), eq(auditRunsTable.periodTo, to)))
    .limit(1);
  if (existing.length > 0) {
    console.log(`[cron] Monthly audit for ${from} → ${to} already exists (#${existing[0].id}); skipping.`);
    return;
  }

  const report = await runBooksSanity({ from, to });
  const anomalyCount = report.anomalies.reduce((s, a) => s + a.count, 0);
  const highCount = report.anomalies.filter((a) => a.severity === "high").reduce((s, a) => s + a.count, 0);
  const totalImpact = report.anomalies.reduce((s, a) => s + (a.totalAmount || 0), 0);

  let inserted: typeof auditRunsTable.$inferSelect;
  try {
    [inserted] = await db.insert(auditRunsTable).values({
      periodFrom: from,
      periodTo: to,
      completedAt: null,
      completedBy: null,
      source: "cron",
      notes: null,
      anomalyCount,
      highCount,
      totalImpact: String(totalImpact),
      snapshot: report,
    }).returning();
  } catch (err) {
    // Unique-index violation: another worker beat us to the insert. Treat
    // as a no-op so cron retries don't crash the loop.
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("audit_runs_cron_unique_idx") || msg.includes("duplicate key")) {
      console.log(`[cron] Monthly audit for ${from} → ${to} was inserted concurrently; skipping.`);
      return;
    }
    throw err;
  }

  // Best-effort email — never fails the audit save
  try {
    const result = await sendMonthlyAuditEmail({
      auditId: inserted.id,
      periodFrom: from,
      periodTo: to,
      anomalyCount,
      highCount,
      totalImpact,
      report,
    });
    if (result.ok) {
      await db.update(auditRunsTable).set({ emailSentAt: new Date() }).where(eq(auditRunsTable.id, inserted.id));
      console.log(`[cron] Monthly audit #${inserted.id} emailed`);
    } else {
      console.warn(`[cron] Monthly audit #${inserted.id} saved but email failed: ${result.error}`);
    }
  } catch (err) {
    console.error("[cron] monthly audit email send threw:", err);
  }
}

// ── DICOM Auto-Pull scheduler ────────────────────────────────────────────────
// Every 5 minutes: find all active nodes with autoPull=true whose last pull
// is older than their configured pullIntervalSeconds (or never pulled), and
// create a new dicom_pull_job for each. The local DICOM Pull Agent picks these
// jobs up and executes the actual findscu + movescu commands.

function scheduleDicomAutoPull() {
  cron.schedule("*/5 * * * *", async () => {
    try {
      await fireDicomAutoPull();
    } catch (err) {
      console.error("[cron] DICOM auto-pull check failed:", err);
    }
  });
  console.log("[cron] DICOM auto-pull scheduler started (checks every 5 minutes)");
}

async function fireDicomAutoPull() {
  // X-ray (DX/CR) job creation stays on during the billing window — the pull
  // is the backstop that catches unbilled X-rays. MRI/CT creation still
  // defers to peak hours; USG pushes via C-STORE and needs no pull.
  const peak = isClinicPeakHours();
  if (peak) {
    console.log(`[cron] DICOM auto-pull limited to X-ray (DX/CR) nodes — clinic peak hours (${clinicPeakHoursLabel()})`);
  }
  const now = new Date();

  // Fetch all active nodes with autoPull enabled
  const nodes = await db.select().from(dicomNodesTable)
    .where(and(eq(dicomNodesTable.isActive, true), eq(dicomNodesTable.autoPull, true)));

  if (nodes.length === 0) return;

  for (const node of nodes) {
    if (peak && !isXrayModality(node.modality)) continue;
    const intervalMs = (node.pullIntervalSeconds ?? 300) * 1000;
    const lastPull   = node.lastPullAt ? new Date(node.lastPullAt).getTime() : 0;
    const dueAt      = lastPull + intervalMs;

    if (now.getTime() < dueAt) continue; // not yet due

    // Check if there's already a pending or running job for this node
    const [existing] = await db.select({ id: dicomPullJobsTable.id })
      .from(dicomPullJobsTable)
      .where(
        and(
          eq(dicomPullJobsTable.nodeId, node.id),
          or(
            eq(dicomPullJobsTable.status, "pending"),
            eq(dicomPullJobsTable.status, "running"),
          ),
        ),
      )
      .limit(1);

    if (existing) continue; // already queued

    // Calculate date range
    const todayStr = now.toISOString().split("T")[0];
    const hoursBack = node.queryLookbackHours ?? 24;
    const daysBack = Math.max(1, Math.ceil(hoursBack / 24));
    const fromDate = new Date(now);
    fromDate.setDate(fromDate.getDate() - (daysBack - 1));
    fromDate.setHours(0, 0, 0, 0);
    const fromStr = fromDate.toISOString().split("T")[0];

    await db.insert(dicomPullJobsTable).values({
      nodeId:       node.id,
      triggerType:  "auto",
      status:       "pending",
      queryDateFrom: fromStr,
      queryDateTo:   todayStr,
    });

    console.log(`[cron] Created auto pull job for DICOM node ${node.aeTitle} (${node.modality})`);
  }
}

// Catch-up safe: fires as soon as each configured slot's time has passed on
// any day the container happens to be up, as long as today (IST) isn't
// already the persisted slot's last-sent date. Unlike the old exact-minute-
// match + in-memory Set approach, a redeploy/crash during the configured
// minute no longer permanently skips that slot's email — the very next tick
// after restart catches up. dailySummaryLastSentSlots is only stamped by a
// successful SCHEDULED send (inside fireDailySummary), never by the manual
// "Send Summary Now" button, so a manual test-send never blocks the real
// scheduled sends later that day.
//
// Up to 3 times/day are supported via dailySummaryTimes (a JSON array of
// "HH:MM" strings). Times are compared in IST — the same timezone the rest
// of the ERP's "today" logic uses (see istDate.ts) — rather than the
// server process's own local time (which defaults to UTC in this
// container), since comparing in server-local time was the reason the
// scheduled send silently fired 5.5 hours off from what admins configured.
// Per-slot retry windows for the scheduled path only. See
// lib/dailySummaryBackoffPure.ts for the rule and the production numbers behind it; in-memory on
// purpose, so a container restart — the case the persisted stamp exists for — still attempts on the
// very next tick instead of waiting out a window the old process opened.
const summaryBackoffs = new Map<string, SlotBackoff>();

function scheduleDaily() {
  cron.schedule("* * * * *", async () => {
    try {
      const [settings] = await db.select().from(emailSettingsTable).limit(1);
      if (!settings || !settings.dailySummaryEnabled) return;

      let times: string[] = [];
      try {
        const parsed = JSON.parse(settings.dailySummaryTimes || "[]");
        if (Array.isArray(parsed)) times = parsed.filter((t): t is string => typeof t === "string" && /^\d{1,2}:\d{2}$/.test(t));
      } catch { /* malformed — treat as no configured times */ }
      if (times.length === 0) return;

      let lastSentSlots: Record<string, string> = {};
      try {
        const parsed = JSON.parse(settings.dailySummaryLastSentSlots || "{}");
        if (parsed && typeof parsed === "object") lastSentSlots = parsed;
      } catch { /* malformed — treat as never sent */ }

      const now = new Date();
      const todayStr = todayIST(now);
      const { hour: nowHour, minute: nowMinute } = istHourMinute(now);

      for (const time of times) {
        const [hour, minute] = time.split(":").map(Number);
        const scheduledTimePassed =
          nowHour > hour || (nowHour === hour && nowMinute >= minute);

        if (scheduledTimePassed && lastSentSlots[time] !== todayStr) {
          const state = summaryBackoffs.get(time) ?? NEVER_ATTEMPTED;
          const gate = summaryAttemptGate(state, Date.now());
          // Inside the window: do not aggregate the day, do not open a TLS connection, do not log.
          if (!gate.run) continue;
          const sent = await fireDailySummary({
            scheduled: true,
            slot: time,
            logFailure: gate.logThisAttempt,
          });
          if (sent) {
            summaryBackoffs.delete(time);
            if (state.failures > 0) {
              console.log(`[cron] Daily summary slot ${time} sent after ${state.failures} failed attempts`);
            }
          } else {
            const backed = afterSummaryFailure(state, Date.now());
            summaryBackoffs.set(time, backed);
            if (gate.logThisAttempt) {
              const suppressed = suppressedSinceLastLog(gate.attemptNumber);
              console.error(
                `[cron] Daily summary slot ${time}: attempt ${gate.attemptNumber} failed, ` +
                `retrying in ${Math.round(retryDelayMs(backed.failures) / 60_000)} min` +
                (suppressed ? ` (${suppressed} earlier failures not logged separately)` : ""),
              );
            }
          }
        }
      }
    } catch (err) {
      console.error("[cron] daily summary check failed:", err);
    }
  });

  console.log("[cron] Daily summary scheduler started (checks every minute, catch-up safe, IST-based, up to 3 sends/day, backed off while a send keeps failing)");
}

// Films that arrive before their bill are unlinkable at intake — the matching
// study simply does not exist yet — and they sit unlinked until someone presses
// Verify. This runs that same pass every evening at 19:00 IST over the last two
// clinic days. Same shape as scheduleDaily above: the container clock is UTC, so
// the slot is compared in IST and a durable per-day stamp makes it catch-up safe
// across a restart inside the minute. See lib/pacs/billLinkReconciler.ts for the
// kill switch and why the window is two days.
function scheduleBillLinkReconciler() {
  cron.schedule("* * * * *", async () => {
    try {
      await runBillLinkReconcilerIfDue();
    } catch (err) {
      console.error("[cron] bill-link reconcile check failed:", err);
    }
  });

  console.log("[cron] Bill-link reconciler started (19:00 IST daily, catch-up safe, pacs_settings bill_link_reconciler_enabled=false stops it)");
}

// ── WhatsApp reminder scheduler ───────────────────────────────────────────────
// Every minute, checks whatsapp_settings for the configured appointment- and
// dues-reminder times and fires each at most once per day. Both are off by
// default; the run functions themselves re-check the enabled flags, so a
// setting flipped off mid-day never sends. Times use the same server-local
// clock convention as the daily-summary scheduler above.
function scheduleWhatsappReminders() {
  cron.schedule("* * * * *", async () => {
    try {
      const [settings] = await db.select().from(whatsappSettingsTable).limit(1);
      if (!settings || !settings.enabled) return;

      const now = new Date();
      const dateKey = now.toISOString().split("T")[0];

      if (settings.appointmentReminderEnabled && settings.appointmentReminderTime) {
        const [h, m] = settings.appointmentReminderTime.split(":").map(Number);
        const key = `wa-appt-${dateKey}`;
        if (now.getHours() === h && now.getMinutes() === m && !firedToday.has(key)) {
          firedToday.add(key);
          const { runAppointmentReminders } = await import("./routes/whatsapp");
          const r = await runAppointmentReminders();
          console.log(`[cron] WhatsApp appointment reminders: sent=${r.sent} failed=${r.failed} total=${r.total}${r.skipped ? ` (skipped: ${r.reason})` : ""}`);
        }
      }

      if (settings.duesReminderEnabled && settings.duesReminderTime) {
        const [h, m] = settings.duesReminderTime.split(":").map(Number);
        const key = `wa-dues-${dateKey}`;
        if (now.getHours() === h && now.getMinutes() === m && !firedToday.has(key)) {
          firedToday.add(key);
          const { runDuesReminders } = await import("./routes/whatsapp");
          const r = await runDuesReminders();
          console.log(`[cron] WhatsApp dues reminders: sent=${r.sent} failed=${r.failed} total=${r.total}${r.skipped ? ` (skipped: ${r.reason})` : ""}`);
        }
      }

      // Report-delivery unread reminders — reminds ONLY reports staff explicitly
      // sent (not a bulk scan) that remain unread after 24h, capped at one. Fixed
      // daily pass at 12:00 server time; the worker no-ops unless
      // ff_report_delivery_receipts is enabled.
      {
        const key = `wa-report-delivery-${dateKey}`;
        if (now.getHours() === 12 && now.getMinutes() === 0 && !firedToday.has(key)) {
          firedToday.add(key);
          const { runReportDeliveryReminders } = await import("./routes/reportDeliveryTracking");
          const r = await runReportDeliveryReminders();
          console.log(`[cron] WhatsApp report-delivery reminders: sent=${r.sent} failed=${r.failed} total=${r.total}${r.skipped ? ` (skipped: ${r.reason})` : ""}`);
        }
      }
    } catch (err) {
      console.error("[cron] WhatsApp reminder check failed:", err);
    }
  });

  console.log("[cron] WhatsApp reminder scheduler started (checks every minute)");
}

// ── WhatsApp outbox dispatcher (in-process fallback) ─────────────────────────
// n8n's POST /api/internal/automations/whatsapp/dispatch-outbox is the primary
// drain path -- n8n is expected to call it every 1-5 minutes so retries and
// quiet-hours-deferred wa_outbox rows actually go out (see that route's
// comment; sendWhatsAppNow's inline attempt only covers the FIRST try). That
// makes delivery of anything past the first attempt depend entirely on n8n
// being configured and running, which this clinic may not always have set up.
// This is a fallback, not a replacement: every 2 minutes, drain the same
// outbox the same way. dispatchPendingWaOutbox claims rows via
// `FOR UPDATE SKIP LOCKED`, so this running alongside (or instead of) n8n's
// calls can never double-send the same row.
function scheduleWhatsAppOutboxDispatch() {
  cron.schedule("*/2 * * * *", async () => {
    try {
      await runWhatsAppOutboxDispatchTick();
    } catch (err) {
      console.error("[cron] WhatsApp outbox dispatch failed:", err);
    }
  });
  console.log("[cron] WhatsApp outbox dispatch scheduler started (fallback, every 2 minutes)");
}

/** The every-2-minutes drain itself, callable without the cron timer (the same
 *  shape as every other schedule in this file, and what lets the reclaim
 *  visibility below be tested against the real code path). */
export async function runWhatsAppOutboxDispatchTick() {
  const { dispatchPendingWaOutbox } = await import("./services/whatsapp/WhatsAppOutbox");
  // Peak: drain slowly so bill-created WhatsApps still leave, without a
  // 20-row HTTP burst competing with desk saves every 2 minutes.
  const limit = isClinicPeakHours() ? 5 : 20;
  const result = await dispatchPendingWaOutbox({ limit, workerId: "in-process-cron" });
  // A tick that only recovers abandoned claims claims nothing (the reclaimed
  // row goes back to `queued` with a backoff, so it is not due yet), so
  // gating on `claimed` alone would leave the one event a clinic most needs
  // to see — a message nobody was sending — absent from the log.
  if (result.claimed > 0 || result.recovered > 0 || result.conflicts > 0) {
    console.log(
      `[cron] WhatsApp outbox dispatch: claimed=${result.claimed} sent=${result.sent} failed=${result.failed}`
      + ` dead=${result.dead} suppressed=${result.suppressed} recovered=${result.recovered} conflicts=${result.conflicts}`,
    );
  }
  return result;
}

// Manual triggers used by the internal-cron endpoints (and callable in tests).
export async function runWhatsappAppointmentReminders() {
  const { runAppointmentReminders } = await import("./routes/whatsapp");
  return runAppointmentReminders();
}

export async function runWhatsappDuesReminders() {
  const { runDuesReminders } = await import("./routes/whatsapp");
  return runDuesReminders();
}

export async function runWhatsappReportDeliveryReminders() {
  const { runReportDeliveryReminders } = await import("./routes/reportDeliveryTracking");
  return runReportDeliveryReminders();
}

// Recall / follow-up engine — once daily at 10:00 server time: derive due
// recalls from recently-delivered reports, then WhatsApp the due ones. Both
// steps no-op unless ff_recall_engine is enabled. Idempotent generation.
function scheduleRecall() {
  cron.schedule("* * * * *", async () => {
    try {
      const now = new Date();
      const dateKey = now.toISOString().split("T")[0];
      const key = `recall-${dateKey}`;
      if (now.getHours() === 10 && now.getMinutes() === 0 && !firedToday.has(key)) {
        firedToday.add(key);
        const { runRecallGeneration, runRecallSends } = await import("./routes/recall");
        const gen = await runRecallGeneration();
        const sent = await runRecallSends();
        console.log(`[cron] Recall: queued=${gen.queued} scanned=${gen.scanned} sent=${sent.sent} failed=${sent.failed}${sent.skipped ? ` (skipped: ${sent.reason})` : ""}`);
      }
    } catch (err) {
      console.error("[cron] Recall check failed:", err);
    }
  });
  console.log("[cron] Recall scheduler started (checks every minute)");
}

export async function runRecallNow() {
  const { runRecallGeneration, runRecallSends } = await import("./routes/recall");
  const generated = await runRecallGeneration();
  const sent = await runRecallSends();
  return { generated, sent };
}

// Post-report feedback / NPS invites — once daily at 10:30 server time. Mints
// tokenized links for recently-delivered reports and WhatsApps them. No-ops
// unless ff_feedback_nps is enabled. Idempotent (unique report_id).
function scheduleFeedbackInvites() {
  cron.schedule("* * * * *", async () => {
    try {
      const now = new Date();
      const dateKey = now.toISOString().split("T")[0];
      const key = `feedback-${dateKey}`;
      if (now.getHours() === 10 && now.getMinutes() === 30 && !firedToday.has(key)) {
        firedToday.add(key);
        const { runFeedbackInvites } = await import("./routes/feedback");
        const r = await runFeedbackInvites();
        console.log(`[cron] Feedback invites: created=${r.created} sent=${r.sent} failed=${r.failed}${r.skipped ? ` (skipped: ${r.reason})` : ""}`);
      }
    } catch (err) {
      console.error("[cron] Feedback invite check failed:", err);
    }
  });
  console.log("[cron] Feedback invite scheduler started (checks every minute)");
}

export async function runFeedbackInvitesNow() {
  const { runFeedbackInvites } = await import("./routes/feedback");
  return runFeedbackInvites();
}

// Operational-health anomaly scan — every 30 minutes. Evaluates live metrics
// against thresholds and raises anomaly_alerts (deduped) + notifies admins.
// No-ops unless ff_ops_cockpit is enabled.
function scheduleOpsAnomalyScan() {
  cron.schedule("*/30 * * * *", async () => {
    try {
      const { runOpsAnomalyScan } = await import("./routes/opsCockpit");
      const r = await runOpsAnomalyScan();
      // `runOpsAnomalyScan` never throws, so without this branch a scan that could not read
      // its metrics prints nothing at all — `scanned=0 created=0` is also an idle clinic.
      if (r.failed) console.error(`[cron] Ops anomaly scan DID NOT RUN: ${r.reason}`);
      else if (!r.skipped && (r.created > 0 || r.scanned > 0)) {
        console.log(`[cron] Ops anomaly scan: scanned=${r.scanned} created=${r.created} deduped=${r.deduped}`);
      }
    } catch (err) {
      console.error("[cron] Ops anomaly scan failed:", err);
    }
  });
  console.log("[cron] Ops anomaly scanner started (every 30 min)");
}

export async function runOpsAnomalyScanNow() {
  const { runOpsAnomalyScan } = await import("./routes/opsCockpit");
  return runOpsAnomalyScan();
}

// ── Commission eligibility reconcile — hold/release audit trail + auto-release ──
// Recomputes each recent order's referral commission + eligibility under the
// clinic's commission_eligibility_policy and appends an event to
// commission_status_events whenever an order goes On Hold or is Released. This is
// the auto-release mechanism (a held commission's release is recorded here once
// its payment/report condition is met) and the complete transition audit trail.
// The maths is imported from ./lib/commissionCalc — the same module the plugin's
// commission.ts and doctor-ledger.ts use — so this job can never judge an order
// against a different figure from the one the Referral Report shows.
const RECONCILE_LOOKBACK_DAYS = 180;

async function fireCommissionReconcile(): Promise<{ transitions: number }> {
  const [clinic] = await db.select({
    policy: clinicSettingsTable.commissionEligibilityPolicy,
    minAmount: clinicSettingsTable.commissionEligibilityMinAmount,
    vipPercentage: clinicSettingsTable.vipPercentage,
    discountMode: clinicSettingsTable.commissionDiscountMode,
    outsourcedBasis: clinicSettingsTable.commissionOutsourcedBasis,
  }).from(clinicSettingsTable).limit(1);
  const policy = clinic?.policy ?? "full_payment_collected";
  const minAmount = Number(clinic?.minAmount ?? 0);
  const vipPct = clinic?.vipPercentage ? Number(clinic.vipPercentage) : 50;
  const discountMode = clinic?.discountMode ?? "none";
  const outsourcedBasis = clinic?.outsourcedBasis ?? "price";
  const needsReport = NEEDS_REPORT_STATUS(policy);

  const since = new Date();
  since.setDate(since.getDate() - RECONCILE_LOOKBACK_DAYS);

  const orders = await db.select().from(ordersTable).where(gte(ordersTable.createdAt, since));
  const orderIds = orders.map(o => o.id);
  if (!orderIds.length) return { transitions: 0 };

  const [doctors, rules, tests, orderTests, bills, tokens, lastEvents] = await Promise.all([
    db.select().from(doctorsTable),
    db.select().from(commissionRulesTable).orderBy(commissionRulesTable.id),
    db.select({ id: testsTable.id, name: testsTable.name, category: testsTable.category, testType: testsTable.testType }).from(testsTable),
    db.select().from(orderTestsTable).where(and(inArray(orderTestsTable.orderId, orderIds), ne(orderTestsTable.status, "cancelled"))),
    db.select({ orderId: billsTable.orderId, status: billsTable.status, paid: billsTable.paidAmount, balance: billsTable.balanceAmount, total: billsTable.totalAmount, discount: billsTable.discount }).from(billsTable).where(inArray(billsTable.orderId, orderIds)),
    db.select({ orderTestId: testTokensTable.orderTestId }).from(testTokensTable).where(and(inArray(testTokensTable.orderId, orderIds), sql`${testTokensTable.priority} > 0`)),
    db.select({ orderId: commissionStatusEventsTable.orderId, newStatus: commissionStatusEventsTable.newStatus, createdAt: commissionStatusEventsTable.createdAt }).from(commissionStatusEventsTable).where(inArray(commissionStatusEventsTable.orderId, orderIds)),
  ]);
  const testMap = new Map(tests.map(t => [t.id, { category: t.category, testType: t.testType, name: t.name }]));
  const testAliasIndex = buildTestNameAliasIndex(tests);
  const doctorMap = new Map(doctors.map(d => [d.id, d]));
  const billByOrderRaw = indexCommissionBillsByOrderId(bills);
  const billByOrder = new Map<number, { status: string | null; paid: string; balance: string; total: string; discount: number }>();
  for (const [oid, b] of billByOrderRaw) {
    billByOrder.set(oid, {
      status: b.status ?? null,
      paid: b.paid,
      balance: b.balance,
      total: b.total,
      discount: Number(b.discount ?? 0),
    });
  }
  const vipIds = new Set(tokens.map(t => t.orderTestId).filter(Boolean) as number[]);

  let reportStatus = new Map<number, { finalized: boolean; delivered: boolean }>();
  if (needsReport) {
    const activeByOrder = new Map<number, number[]>();
    for (const ot of orderTests) { const a = activeByOrder.get(ot.orderId) ?? []; a.push(ot.id); activeByOrder.set(ot.orderId, a); }
    const [prs, rss] = await Promise.all([
      db.select({ orderTestId: patientReportsTable.orderTestId, status: patientReportsTable.status }).from(patientReportsTable).where(inArray(patientReportsTable.orderId, orderIds)),
      db.select({ orderTestId: radiologyStudiesTable.orderTestId, status: radiologyStudiesTable.status }).from(radiologyStudiesTable).where(inArray(radiologyStudiesTable.orderId, orderIds)),
    ]);
    const fin = new Set<number>(), del = new Set<number>();
    for (const r of prs) { if (r.orderTestId == null) continue; if (r.status === "verified" || r.status === "delivered") fin.add(r.orderTestId); if (r.status === "delivered") del.add(r.orderTestId); }
    for (const r of rss) { if (r.orderTestId == null) continue; if (r.status === "reported_final" || r.status === "delivered") fin.add(r.orderTestId); if (r.status === "delivered") del.add(r.orderTestId); }
    for (const [oid, ids] of activeByOrder) reportStatus.set(oid, { finalized: ids.length > 0 && ids.every(i => fin.has(i)), delivered: ids.length > 0 && ids.every(i => del.has(i)) });
  }

  const lastStatusByOrder = new Map<number, string>();
  const lastAtByOrder = new Map<number, number>();
  for (const e of lastEvents) {
    const t = e.createdAt ? new Date(e.createdAt).getTime() : 0;
    if (!lastAtByOrder.has(e.orderId) || t >= (lastAtByOrder.get(e.orderId) ?? 0)) { lastAtByOrder.set(e.orderId, t); lastStatusByOrder.set(e.orderId, e.newStatus); }
  }

  const toInsert: (typeof commissionStatusEventsTable.$inferInsert)[] = [];
  for (const order of orders) {
    if (order.doctorId == null) continue;
    const doctor = doctorMap.get(order.doctorId);
    if (!doctor) continue;
    const ots = orderTests.filter(ot => ot.orderId === order.id);
    if (!ots.length) continue;
    const bill = billByOrder.get(order.id);
    // Unbilled / cancelled-bill-only orders never enter commission — same rule
    // as Referral Report and Doctor Ledger (no status events for them either).
    if (!isCommissionBillEligible(bill)) continue;
    const dRules = rulesForDoctor(rules, order.doctorId);
    let raw = 0;
    for (const ot of ots) {
      raw += calcTestCommission(ot, testMap.get(ot.testId), dRules, doctor, vipIds, vipPct, outsourcedBasis, testAliasIndex).commission;
    }
    // Judge — and record — the NET commission, i.e. after the clinic's
    // bill-discount deduction. The Referral Report and the Doctor Ledger both
    // work in net; using gross here would make the "collected >= commission"
    // policy disagree with them and would record an inflated amount in the
    // audit trail (which the ledger's clawback panel reads back).
    const { net: netCommission } = applyDiscountDeduction(raw, bill?.discount ?? 0, discountMode);
    const rep = reportStatus.get(order.id);
    const { held, reason } = computeCommissionHold({
      cfg: { policy, minAmount },
      hasBill: true, billStatus: bill?.status ?? null,
      paidAmount: Number(bill?.paid ?? 0),
      balanceAmount: Number(bill?.balance ?? 0),
      totalAmount: Number(bill?.total ?? 0),
      reportFinalized: rep?.finalized ?? false, reportDelivered: rep?.delivered ?? false,
      commissionAmount: netCommission,
    });
    const newStatus = held ? "on_hold" : "eligible";
    const last = lastStatusByOrder.get(order.id);
    // Log only meaningful transitions: first hold, hold→release, release→hold.
    const shouldLog = held ? last !== "on_hold" : last === "on_hold";
    if (!shouldLog) continue;
    toInsert.push({
      orderId: order.id, doctorId: order.doctorId, billId: null,
      commissionAmount: netCommission.toFixed(2), oldStatus: last ?? null, newStatus, policy, reason,
    });
  }

  if (toInsert.length) {
    await db.insert(commissionStatusEventsTable).values(toInsert);
    console.log(`[cron] commission reconcile: ${toInsert.length} hold/release transition(s) recorded`);
  }
  return { transitions: toInsert.length };
}

// ── Monthly referral-activity summary email ──────────────────────────────────
// Answers "who referred how much work last month" for the clinic's own email
// recipients. It counts referrals and sums what was billed; it never computes,
// reads or mails a commission figure, rate or payout — deliberately, because
// those stay behind the pen drive. Off by default (email_settings).
async function fireMonthlyReferralSummary(now: Date, opts?: { force?: boolean }): Promise<{ sent: boolean; reason?: string }> {
  const [settings] = await db.select().from(emailSettingsTable).limit(1);
  if (!settings) return { sent: false, reason: "Email settings not configured" };
  if (!settings.monthlyReferralSummaryEnabled && !opts?.force) return { sent: false, reason: "disabled" };

  // Previous calendar month.
  const prevEnd = new Date(now.getFullYear(), now.getMonth(), 0);
  const prevStart = new Date(prevEnd.getFullYear(), prevEnd.getMonth(), 1);
  const from = `${prevStart.getFullYear()}-${pad2(prevStart.getMonth() + 1)}-${pad2(prevStart.getDate())}`;
  const to = `${prevEnd.getFullYear()}-${pad2(prevEnd.getMonth() + 1)}-${pad2(prevEnd.getDate())}`;

  // Restart-safe: a send already recorded for this period is not repeated.
  const stamp = `${from}..${to}`;
  if (!opts?.force && settings.monthlyReferralSummaryLastSent === stamp) {
    return { sent: false, reason: "already sent for this period" };
  }

  const fromTs = new Date(`${from}T00:00:00.000Z`);
  const toTs = new Date(`${to}T23:59:59.999Z`);

  // One row per referring doctor: visits, tests and what was billed. Cancelled
  // test lines are excluded, matching every other report.
  const perDoctor = await db
    .select({
      name: doctorsTable.name,
      specialization: doctorsTable.specialization,
      visits: sql<string>`COUNT(DISTINCT ${ordersTable.id})`,
      tests: sql<string>`COUNT(${orderTestsTable.id})`,
      billed: sql<string>`COALESCE(SUM(${orderTestsTable.price}), 0)`,
    })
    .from(ordersTable)
    .innerJoin(doctorsTable, eq(ordersTable.doctorId, doctorsTable.id))
    .innerJoin(orderTestsTable, eq(orderTestsTable.orderId, ordersTable.id))
    .where(and(
      gte(ordersTable.createdAt, fromTs),
      lte(ordersTable.createdAt, toTs),
      ne(orderTestsTable.status, "cancelled"),
    ))
    .groupBy(doctorsTable.id, doctorsTable.name, doctorsTable.specialization);

  const doctorRows = perDoctor
    .map(r => ({
      name: r.name,
      specialization: r.specialization,
      visits: Number(r.visits),
      tests: Number(r.tests),
      billed: Number(r.billed),
    }))
    .sort((a, b) => b.visits - a.visits || b.billed - a.billed);

  const topTestsRaw = await db
    .select({ name: testsTable.name, count: sql<string>`COUNT(*)` })
    .from(orderTestsTable)
    .innerJoin(ordersTable, eq(orderTestsTable.orderId, ordersTable.id))
    .innerJoin(testsTable, eq(orderTestsTable.testId, testsTable.id))
    .where(and(
      gte(ordersTable.createdAt, fromTs),
      lte(ordersTable.createdAt, toTs),
      ne(orderTestsTable.status, "cancelled"),
      sql`${ordersTable.doctorId} IS NOT NULL`,
    ))
    .groupBy(testsTable.id, testsTable.name)
    .orderBy(sql`COUNT(*) DESC`)
    .limit(10);

  const { sendMonthlyReferralSummaryEmail } = await import("./email");
  const result = await sendMonthlyReferralSummaryEmail({
    periodFrom: from,
    periodTo: to,
    doctors: doctorRows,
    totals: {
      doctors: doctorRows.length,
      visits: doctorRows.reduce((s, d) => s + d.visits, 0),
      tests: doctorRows.reduce((s, d) => s + d.tests, 0),
      billed: doctorRows.reduce((s, d) => s + d.billed, 0),
    },
    topTests: topTestsRaw.map(t => ({ name: t.name, count: Number(t.count) })),
  }, { force: opts?.force });

  if (!result.ok) {
    console.error(`[cron] Monthly referral summary not sent: ${result.error}`);
    return { sent: false, reason: result.error };
  }

  // Stamp only a real scheduled send, so a forced test run does not consume the
  // month's slot.
  if (!opts?.force) {
    await db.update(emailSettingsTable)
      .set({ monthlyReferralSummaryLastSent: stamp })
      .where(eq(emailSettingsTable.id, settings.id));
  }
  console.log(`[cron] Monthly referral summary sent for ${from} → ${to} (${doctorRows.length} doctors)`);
  return { sent: true };
}

function scheduleMonthlyReferralSummary() {
  // 07:00 on day 1 — an hour after the money-trail audit, so the two monthly
  // emails do not arrive together. The date stamp makes a missed minute
  // recoverable on any later tick that same day.
  cron.schedule("*/5 * * * *", async () => {
    try {
      const now = new Date();
      if (now.getDate() !== 1) return;
      if (now.getHours() < 7) return;
      await fireMonthlyReferralSummary(now);
    } catch (err) {
      console.error("[cron] monthly referral summary failed:", err);
    }
  });
  console.log("[cron] Monthly referral summary scheduler started (day 1, from 07:00; off unless enabled)");
}

export async function runMonthlyReferralSummaryNow(opts?: { force?: boolean }): Promise<{ sent: boolean; reason?: string }> {
  return fireMonthlyReferralSummary(new Date(), { force: opts?.force ?? true });
}

function scheduleCommissionReconcile() {
  // Hourly at minute 20 — records hold/release transitions and auto-releases.
  cron.schedule("20 * * * *", async () => {
    try {
      if (isClinicPeakHours()) {
        console.log(`[cron] commission reconcile deferred — clinic peak hours (${clinicPeakHoursLabel()})`);
        return;
      }
      await fireCommissionReconcile();
    }
    catch (err) { console.error("[cron] commission reconcile failed:", err); }
  });
  console.log("[cron] Commission eligibility reconcile scheduler started (hourly)");
}

/** Off-peak catch-up for vouchers deferred during peak desk hours. */
function scheduleDeferredPaymentVouchers() {
  cron.schedule("*/10 * * * *", async () => {
    try {
      if (isClinicPeakHours()) {
        return;
      }
      const { backfillDeferredPaymentVouchers } = await import("./lib/auto-voucher");
      const r = await backfillDeferredPaymentVouchers({ limit: 25 });
      if (r.attempted > 0) {
        console.log(`[cron] deferred payment vouchers backfilled: ${r.attempted}`);
      }
    } catch (err) {
      console.error("[cron] deferred payment voucher backfill failed:", err);
    }
  });
  console.log("[cron] Deferred payment voucher backfill started (every 10 min, off-peak only)");
}

export async function runCommissionReconcileNow(): Promise<{ transitions: number }> {
  return fireCommissionReconcile();
}

// force=true bypasses the dailySummaryEnabled toggle, used by the manual
// "Send Summary Now" admin button — it never stamps dailySummaryLastSentSlots
// (scheduled stays false), so a manual preview never blocks the real
// scheduled send later that day.
export async function runDailySummary(force = false) {
  return fireDailySummary({ scheduled: false, force });
}

async function fireDailySummary(opts: {
  scheduled: boolean;
  force?: boolean;
  slot?: string;
  /** Scheduled path only: false when the retry rule says this failure is one of the repeats. */
  logFailure?: boolean;
}): Promise<boolean> {
  try {
    const now = new Date();
    // IST calendar day — same bounds as Daily Summary / My Daily Summary
    // (not server-local midnight, which drifts for Synology hosts on UTC).
    const dateStr = todayIST(now);
    const todayStart = new Date(`${dateStr}T00:00:00+05:30`);
    const todayEnd = new Date(`${dateStr}T23:59:59.999+05:30`);
    const inToday = (col: any) => and(gte(col, todayStart), lte(col, todayEnd));

    const [bills, payments, audits, expenses, newPatients, orderTestRows] = await Promise.all([
      db.select().from(billsTable).where(inToday(billsTable.createdAt)),
      db.select().from(paymentsTable).where(inToday(paymentsTable.createdAt)),
      db.select().from(billAuditsTable).where(inToday(billAuditsTable.createdAt)),
      db.select().from(expensesTable).where(inToday(expensesTable.createdAt)),
      db.select().from(patientsTable).where(inToday(patientsTable.createdAt)),
      db
        .select({ testName: testsTable.name })
        .from(orderTestsTable)
        .innerJoin(ordersTable, eq(orderTestsTable.orderId, ordersTable.id))
        .innerJoin(testsTable, eq(orderTestsTable.testId, testsTable.id))
        .where(and(inToday(ordersTable.createdAt), ne(orderTestsTable.status, "cancelled"))),
    ]);

    const totalRevenue = payments.reduce((s, p) => s + Number(p.amount), 0);
    const totalBills = bills.length;
    const paidBills = bills.filter(b => b.status === "paid").length;
    const pendingBills = bills.filter(b => b.status === "pending" || b.status === "partial").length;
    const totalPayments = totalRevenue;
    const billsEdited = new Set(audits.map(a => a.billId)).size;

    // Cash vs. digital vs. unclassified/suspense — same locked business rule
    // (never silently fold an unrecognized method into cash or digital) used
    // by daily-summary.ts, reused here via the shared classifier lib.
    let cashCollected = 0, digitalCollected = 0, unclassifiedCollected = 0;
    for (const p of payments) {
      const amt = Number(p.amount);
      if (isPhysicalCash(p.method)) cashCollected += amt;
      else if (isDigitalSettlement(p.method)) digitalCollected += amt;
      else unclassifiedCollected += amt;
    }

    const nonCancelledBills = bills.filter(b => b.status !== "cancelled");
    const discountsGiven = bills.reduce((s, b) => s + Number(b.discount || 0), 0);
    const refundAmount = payments
      .filter((p) => Number(p.amount) < 0)
      .reduce((s, p) => s + Math.abs(Number(p.amount)), 0);
    const cancelledBillAmount = bills
      .filter((b) => b.status === "cancelled")
      .reduce((s, b) => s + Number(b.totalAmount || 0), 0);
    // Kept for email template compat — prefer separate refunds/cancelled rows.
    const refundsAndCancellations = refundAmount;
    const averageBillValue = nonCancelledBills.length > 0
      ? nonCancelledBills.reduce((s, b) => s + Number(b.totalAmount), 0) / nonCancelledBills.length
      : 0;

    let cashExpenses = 0, digitalExpenses = 0;
    for (const e of expenses) {
      const amt = Number(e.amount);
      // Blank payment_mode → cash (same as day-close splitCashExpenses /
      // autoVoucherForExpense). isPhysicalCash("") is false / unknown.
      const mode = (e.paymentMode ?? "").toString().trim();
      if (!mode || isPhysicalCash(mode)) cashExpenses += amt;
      else digitalExpenses += amt;
    }

    const outstandingResult = await db.execute<{ total: string }>(
      sql`SELECT COALESCE(SUM(balance_amount::numeric), 0)::text AS total FROM bills WHERE status IN ('pending','partial') AND balance_amount::numeric > 0`
    );
    const outstandingRows = (outstandingResult as unknown as { rows?: Array<{ total: string }> }).rows
      ?? (outstandingResult as unknown as Array<{ total: string }>);
    const totalOutstandingDues = outstandingRows[0]?.total ?? "0";

    const staffTotals = new Map<string, number>();
    for (const p of payments) {
      const name = p.recordedByName || "Unknown";
      staffTotals.set(name, (staffTotals.get(name) || 0) + Number(p.amount));
    }
    const staffWise = [...staffTotals.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, amount]) => ({ name, amount }));

    const testCounts = new Map<string, number>();
    for (const row of orderTestRows) {
      testCounts.set(row.testName, (testCounts.get(row.testName) || 0) + 1);
    }
    const topTests = [...testCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([name, count]) => ({ name, count }));

    // My Activity Logs: recent bill edits/audits today (max 10 most recent)
    const billMap = new Map(bills.map(b => [b.id, b.billNumber]));
    const activityLogs = audits
      .sort((a, b) => (b.createdAt?.getTime() || 0) - (a.createdAt?.getTime() || 0))
      .slice(0, 10)
      .map(a => ({
        billNumber: billMap.get(a.billId) || `Bill ${a.billId}`,
        editor: a.editedBy || "Unknown",
        action: a.changeType || "edited",
      }));

    // Outstanding Bills: breakdown by status (clinic-wide, not just today's)
    const outstandingBreakdownResult = await db.execute<{ status: string; count: string; total: string }>(
      sql`SELECT status, COUNT(*)::text AS count, COALESCE(SUM(balance_amount::numeric), 0)::text AS total FROM bills WHERE status IN ('pending','partial') AND balance_amount::numeric > 0 GROUP BY status ORDER BY status`
    );
    const outstandingBreakdownRows = (outstandingBreakdownResult as unknown as { rows?: Array<{ status: string; count: string; total: string }> }).rows
      ?? (outstandingBreakdownResult as unknown as Array<{ status: string; count: string; total: string }>);
    const outstandingBills = outstandingBreakdownRows.map(r => ({
      status: r.status.charAt(0).toUpperCase() + r.status.slice(1),
      count: r.count,
      amount: Number(r.total),
    }));

    // Discount Given: breakdown of discounts by reason (today's bills only)
    const discountBreakdown = new Map<string, number>();
    for (const b of bills) {
      if (Number(b.discount || 0) > 0) {
        const reason = b.discountReason || "No reason specified";
        discountBreakdown.set(reason, (discountBreakdown.get(reason) || 0) + Number(b.discount));
      }
    }
    const discountDetails = [...discountBreakdown.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([reason, amount]) => ({ reason, amount }));

    const today = now.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });

    await sendDailySummaryEmail({
      date: today,
      totalRevenue,
      totalBills,
      paidBills,
      pendingBills,
      totalPayments,
      billsEdited,
      cashCollected,
      digitalCollected,
      unclassifiedCollected,
      discountsGiven,
      refundsAndCancellations,
      refundAmount,
      cancelledBillAmount,
      averageBillValue,
      newPatients: newPatients.length,
      totalOutstandingDues: Number(totalOutstandingDues || 0),
      cashExpenses,
      digitalExpenses,
      staffWise,
      topTests,
      activityLogs,
      outstandingBills,
      discountDetails,
    }, { force: opts.force });

    // A manual send that succeeds proves the transport works, so every slot's window is dropped and
    // the next scheduled tick attempts immediately rather than waiting out a stale backoff.
    if (!opts.scheduled) summaryBackoffs.clear();

    if (opts.scheduled && opts.slot) {
      const [settingsRow] = await db
        .select({ id: emailSettingsTable.id, dailySummaryLastSentSlots: emailSettingsTable.dailySummaryLastSentSlots })
        .from(emailSettingsTable)
        .limit(1);
      if (settingsRow) {
        let slots: Record<string, string> = {};
        try {
          const parsed = JSON.parse(settingsRow.dailySummaryLastSentSlots || "{}");
          if (parsed && typeof parsed === "object") slots = parsed;
        } catch { /* malformed — start fresh */ }
        slots[opts.slot] = todayIST(now);
        await db
          .update(emailSettingsTable)
          .set({ dailySummaryLastSentSlots: JSON.stringify(slots) })
          .where(eq(emailSettingsTable.id, settingsRow.id));
      }
    }

    console.log(`[cron] Daily summary sent for ${today}`);
    return true;
  } catch (err) {
    // The scheduled caller owns the retry window, so it decides whether this is one of the
    // repetitions. A manual send always prints, because the admin is waiting on the reason.
    if (opts.logFailure !== false) console.error("[cron] Failed to send daily summary:", err);
    return false;
  }
}

// ── Banking Auto-Sync (every 5 minutes) ──────────────────────────────────────────────────────────────

function scheduleBankingAutoSync() {
  cron.schedule("*/5 * * * *", async () => {
    try {
      await fireBankingAutoSync();
    } catch (err) {
      console.error("[cron] Banking auto-sync failed:", err);
    }
  });
  console.log("[cron] Banking auto-sync scheduler started (runs every 5 minutes)");
}

export async function fireBankingAutoSync() {
  if (isClinicPeakHours()) {
    console.log(`[cron] Banking auto-sync deferred — clinic peak hours (${clinicPeakHoursLabel()})`);
    return;
  }
  const { db } = await import("@workspace/db");
  const { bankAccountsTable, bankTransactionsTable } = await import("@workspace/db/schema");
  const { eq, and, gte } = await import("drizzle-orm");
  const { createProvider } = await import("./services/banking/BankProviderFactory");
  const { batchReconcile } = await import("./services/banking/ReconciliationEngine");

  const accounts = await db.select().from(bankAccountsTable).where(eq(bankAccountsTable.status, "active"));
  if (accounts.length === 0) return;

  let imported = 0;
  for (const account of accounts) {
    try {
      const config = (account.providerConfig as Record<string, unknown> | null) ?? undefined;
      const provider = await createProvider(account.provider, config);
      const since = new Date(Date.now() - 48 * 60 * 60 * 1000); // last 48 hours
      const txs = await provider.getTransactions(account.maskedAccountNumber, { fromDate: since, limit: 200 });
      const values = txs.map((t) => ({
        bankAccountId: account.id,
        provider: account.provider,
        externalTransactionId: t.externalTransactionId,
        transactionDate: t.transactionDate,
        description: t.description,
        amount: String(t.amount),
        type: t.type,
        balanceAfter: t.balanceAfter !== undefined ? String(t.balanceAfter) : null,
        utr: t.utr ?? null,
        referenceNumber: t.referenceNumber ?? null,
        rawPayload: t.rawPayload ?? null,
        reconciliationStatus: "unreconciled" as const,
      }));
      if (values.length > 0) {
        await db.insert(bankTransactionsTable).values(values).onConflictDoNothing();
        imported += values.length;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cron] Auto-sync failed for ${account.provider} account #${account.id}:`, msg);
    }
  }

  if (imported > 0) {
    console.log(`[cron] Banking auto-sync imported ${imported} transactions`);
    // Run batch reconciliation on new transactions
    try {
      const result = await batchReconcile({ autoCloseThreshold: 80, performedBy: "cron" });
      console.log(`[cron] Auto-reconciliation: ${result.matched} matched, ${result.autoClosed} auto-closed, ${result.failed} failed`);
    } catch (err) {
      console.error("[cron] Auto-reconciliation failed:", err);
    }
  }
}

// ── Queue Display: patient "almost up" pings + staff offline-TV alerts ──────
// Both are off by default per room (queue_display_settings toggles). Runs
// every 2 minutes — frequent enough that a patient ping still feels timely,
// infrequent enough not to spam the WhatsApp provider on a busy queue.
function scheduleQueueDisplayAlerts() {
  cron.schedule("*/2 * * * *", async () => {
    try {
      const { runPatientPingSweep } = await import("./lib/queueDisplayPingScheduler");
      const r = await runPatientPingSweep();
      if (r.pinged > 0) console.log(`[cron] Queue display: sent ${r.pinged} patient ping(s)`);
    } catch (err) {
      console.error("[cron] Queue display patient ping sweep failed:", err);
    }
    try {
      await checkQueueDisplayOfflineAlerts();
    } catch (err) {
      console.error("[cron] Queue display offline-alert check failed:", err);
    }
  });
  console.log("[cron] Queue display patient-ping + offline-alert scheduler started (runs every 2 minutes)");
}

function scheduleInventoryLowStockAlerts() {
  cron.schedule("0 */6 * * *", async () => {
    try {
      const { runScheduledLowStockAlert } = await import("./lib/inventoryLowStockAlerts");
      await runScheduledLowStockAlert();
    } catch (err) {
      console.error("[cron] Low stock alert failed:", err);
    }
  });
  console.log("[cron] Inventory low-stock alert scheduler started (every 6 hours)");
}

async function checkQueueDisplayOfflineAlerts() {
  const { queueDisplaySettingsTable } = await import("@workspace/db/schema");
  const { eq } = await import("drizzle-orm");
  const { displayHeartbeatTracker } = await import("./lib/displayHeartbeatTracker");
  const { getWhatsAppService } = await import("./services/whatsapp/WhatsAppService");

  const rooms = await db.select().from(queueDisplaySettingsTable).where(eq(queueDisplaySettingsTable.staffAlertEnabled, true));
  if (rooms.length === 0) return;

  const service = getWhatsAppService();
  for (const room of rooms) {
    if (!room.staffAlertPhone) continue;
    const thresholdMs = room.staffAlertAfterMinutes * 60_000;
    const lastSeen = displayHeartbeatTracker.getLastSeen(room.roomKey);
    const offline = !lastSeen || Date.now() - lastSeen > thresholdMs;
    if (!offline) continue;

    const cooldownMs = 60 * 60_000; // re-alert at most once an hour while it stays down
    const lastAlerted = displayHeartbeatTracker.getLastAlertedAt(room.roomKey);
    if (lastAlerted && Date.now() - lastAlerted < cooldownMs) continue;

    const minutesDark = lastSeen ? Math.round((Date.now() - lastSeen) / 60_000) : null;
    const phone = service.normalizePhone(room.staffAlertPhone);
    const text = `Care Diagnostics: the "${room.roomTitle || room.roomKey}" queue display TV appears offline` +
      (minutesDark ? ` (no heartbeat for ${minutesDark} min)` : " (never connected)") +
      `. Please check the screen.`;

    displayHeartbeatTracker.markAlerted(room.roomKey);
    try {
      const result = await service.sendText(phone, text);
      if (!result.ok) console.warn(`[cron] Queue display offline alert failed for room ${room.roomKey}:`, result.error);
    } catch (err) {
      console.warn(`[cron] Queue display offline alert threw for room ${room.roomKey}:`, err);
    }
  }
}

// ── Fraud Detection (every 30 minutes) ─────────────────────────────────────────────────────────────

function scheduleFraudDetection() {
  cron.schedule("*/30 * * * *", async () => {
    try {
      const { runFraudDetection } = await import("./services/banking/FraudDetectionEngine");
      const result = await runFraudDetection();
      // totalAlerts = newly inserted rows only (deduped candidates are not counted).
      if (result.totalAlerts > 0) {
        const nonzero = Object.entries(result.byRule)
          .filter(([, n]) => n > 0)
          .map(([k, n]) => `${k}=${n}`)
          .join(", ");
        console.log(`[cron] Fraud detection: ${result.totalAlerts} new alerts raised (${nonzero})`);
      }
    } catch (err) {
      console.error("[cron] Fraud detection failed:", err);
    }
  });
  console.log("[cron] Fraud detection scheduler started (runs every 30 minutes)");
}

// ── PACS Puller Stall Watchdog ────────────────────────────────────────────────
// Every 10 minutes: check if the DICOM pull agent has not heartbeated recently.
// If the last heartbeat is older than STALL_THRESHOLD_MINUTES, mark it as stalled
// and send an alert email so the radiologist isn't waiting on scans that aren't
// arriving. This catches network hiccups, Orthanc restarts, and silent agent hangs.
//
// The watchdog does NOT force-restart the agent (that would require a Docker
// restart which could lose in-flight DIMSE transfers). Instead it:
//   1. Updates watchdog_status.status = 'degraded'
//   2. Sends a one-off alert email (max one per stall period)
//   3. Logs clearly so monitoring dashboards pick it up

const STALL_THRESHOLD_MS = 20 * 60 * 1000; // 20 minutes
const STALL_SERVICE_NAME  = "dicom_pull_agent";

function schedulePacsPullerWatchdog() {
  cron.schedule("*/10 * * * *", async () => {
    try {
      await checkPacsPullerStall();
    } catch (err) {
      console.error("[cron] PACS puller watchdog failed:", err);
    }
  });
  console.log("[cron] PACS puller stall watchdog started (checks every 10 minutes)");
}

// The puller watchdog above covers *our* agent. It cannot see a console that has
// left the network: Orthanc stays up, the intake cursor keeps advancing, and the
// only trace is that a modality's bookings stop turning into studies. That is what
// happened to the GE Voluson on 2026-12-02 between 11:10 and 13:22 IST while CT,
// MRI and X-ray kept landing normally. Every 5 minutes this asks, per modality,
// whether an appointment slot has gone past the grace window with no film behind
// it — and reports one episode, closing it when a study lands. A pile-up has to be
// involved, because CR and CT idle for hours between films on an ordinary day. See
// lib/pacs/arrivalWatch.ts for the kill switch and the two settings.
function scheduleArrivalWatch() {
  cron.schedule("*/5 * * * *", async () => {
    try {
      const { runArrivalWatchIfDue } = await import("./lib/pacs/arrivalWatch");
      const result = await runArrivalWatchIfDue();
      if (result.ran && (result.alerts.length || result.recoveries.length)) {
        console.warn(
          `[cron] arrival watch: silent=[${result.alerts.join(", ")}] recovered=[${result.recoveries.join(", ")}]`,
        );
      }
    } catch (err) {
      console.error("[cron] arrival watch failed:", err);
    }
  });
  console.log("[cron] Modality arrival watch started (every 5 min; pacs_settings arrival_watch_grace_minutes, arrival_watch_min_stuck, arrival_watch_enabled)");
}

async function checkPacsPullerStall() {
  // Only run if PACS/DICOM is configured
  if (!process.env["ORTHANC_URL"]) return;

  const [row] = await db
    .select()
    .from(watchdogStatusTable)
    .where(eq(watchdogStatusTable.serviceName, STALL_SERVICE_NAME))
    .limit(1);

  if (!row) return; // Not registered yet — agent hasn't started
  if (!row.lastHeartbeat) return; // Never started — not a stall

  const ageMs = Date.now() - row.lastHeartbeat.getTime();
  if (ageMs <= STALL_THRESHOLD_MS) return; // Healthy

  // Already marked degraded by a previous watchdog run — don't spam emails
  if (row.status === "degraded") return;

  // Mark as stalled in watchdog table
  await db
    .update(watchdogStatusTable)
    .set({
      status:    "degraded",
      lastError: `No heartbeat for ${Math.round(ageMs / 60000)} minutes (threshold: 20 min)`,
      updatedAt: new Date(),
    })
    .where(eq(watchdogStatusTable.id, row.id))
    .catch(() => {});

  const stalledMinutes = Math.round(ageMs / 60000);
  console.warn(
    `[watchdog] PACS pull agent stalled — last heartbeat ${stalledMinutes} minutes ago`,
  );

  // Send one alert email (uses the existing email module — best-effort)
  try {
    const { sendAlertEmail } = await import("./email");
    await sendAlertEmail({
      subject: `⚠️ PACS Pull Agent Stalled — ${stalledMinutes} minutes without activity`,
      html: [
        `<p><strong>Care Diagnostics — Automated Alert</strong></p>`,
        `<p>The DICOM pull agent has not sent a heartbeat for <strong>${stalledMinutes} minutes</strong>.</p>`,
        `<p>New studies from modalities may not be appearing in the worklist.</p>`,
        `<p><strong>Action required:</strong></p>`,
        `<ul>`,
        `  <li>Check the Radiology Operations Dashboard for current Orthanc status.</li>`,
        `  <li>Verify Orthanc is running and accessible: ${process.env["ORTHANC_URL"] || "check ORTHANC_URL env"}</li>`,
        `  <li>Check the care-api container logs: <code>docker logs care-api --tail 100</code></li>`,
        `  <li>If needed, restart the ERP stack to restart the pull agent.</li>`,
        `</ul>`,
        `<p style="color:#888;font-size:12px">This alert was generated by the automated PACS watchdog. It fires once per stall period and will not repeat until the agent recovers and stalls again.</p>`,
      ].join(""),
    });
  } catch {
    // Email failure is non-fatal — the DB record update above is the primary signal
  }
}
