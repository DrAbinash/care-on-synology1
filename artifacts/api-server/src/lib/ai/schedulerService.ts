/**
 * AI Scheduler service — DB layer (Phase P3 / Gate G10).
 *
 * The policy layer above the EXISTING radiology job engine. It decides what to
 * enqueue (aiScheduler.ts pure logic) and enqueues via enqueueAiShadowJob →
 * the existing runner. No new worker/queue. All entry points are gated by the
 * master flag, so a disabled deployment is a hard no-op.
 */
import { db } from "@workspace/db";
import {
  dicomIncomingStudiesTable, studySnapshotsTable, aiProcessingManifestsTable, aiDraftFeedbackTable, dicomRetryQueueTable,
  radiologyWorklistTable, aiShadowDraftsTable,
} from "@workspace/db/schema";
import { and, eq, desc, gte, inArray, isNull, ne, sql } from "drizzle-orm";
import { isFeatureEnabledServer } from "../featureFlags";
import { AI_MASTER_FLAG, getSchedulerConfig, getModalityMode, getModalityPolicies, normalizeAiModality, DEFAULT_SCHEDULER } from "./clinicalConfigService";
import { enqueueAiShadowJob, AI_SHADOW_PIPELINE_JOB } from "./shadowPipeline";
import { jobBacklogCounts, listDeadLetterJobs, markJobRetryable, countDueJobs, peekOvernightAiClaim, getRadiologyJobById } from "../radiologyJobs";
import {
  deriveRadiologyJobConsumerHealth,
  getRadiologyJobConsumerHeartbeat,
} from "../radiologyJobConsumerHeartbeat";
import { isClinicPeakHours, clinicPeakHoursLabel } from "../clinicPeakHours";
import { resolveRadiologyStudyId } from "../canonicalStudy";
import { decideScheduling, isWithinNightWindow, type Priority } from "./aiScheduler";
import { logger } from "../logger";
import { istHourMinute } from "../istDate";
import { isStudyInAgeWindow, selectReprocessAdmissions } from "./studyAgeWindow";
import {
  cancelQueuedShadowJobs,
  duplicateEnqueueReason,
  enrichWorklistOvernightAi,
  findLatestShadowJob,
  overnightQueueStats,
  retryShadowJobs,
  shadowQueueComposition,
} from "./overnightDraftQueue";
import { compareOvernightDraftRows } from "./overnightAiDraftStatus";
import { classifyOvernightDraftYield, type DraftYield } from "./overnightDraftYield";
import { classifyOvernightModelProvenance, type ModelProvenance } from "./overnightModelProvenance";
import { cachedOllamaModelDigest } from "./ollamaModelDigest";
import {
  probeOllamaReachable,
  getProviderEndpointUrl,
  resolveOllamaInferenceEndpoint,
  normalizeOllamaEndpointUrl,
  isOllamaRuntimeEndpointResolverBound,
  CANONICAL_LOCAL_CHAT_VISION_MODEL,
} from "@workspace/ai-providers";
import { resolveLocalAiRuntime } from "../aiPipeline/runtimeConfig";

function nowMinutesLocal(): number {
  // Clinic timezone (Asia/Kolkata) — never use container UTC wall-clock.
  const { hour, minute } = istHourMinute();
  return hour * 60 + minute;
}

async function markWorklistPending(studyInstanceUid: string): Promise<void> {
  try {
    await db
      .update(radiologyWorklistTable)
      .set({ aiDraftStatus: "PENDING", updatedAt: new Date() })
      .where(and(
        eq(radiologyWorklistTable.studyInstanceUID, studyInstanceUid),
        ne(radiologyWorklistTable.aiDraftStatus, "READY"),
      ));
  } catch {
    /* best-effort */
  }
}

/** Enqueue AI for one study, applying the scheduler decision. Returns what happened. */
export async function scheduleStudy(opts: {
  studyInstanceUid: string;
  modality?: string | null;
  priority?: Priority;
  manualRequest?: boolean;
  isFinalized?: boolean;
  arrivalSignature?: string;
  /** When true, studies whose decision is "defer to night" are enqueued now (night cron). */
  forceNightWindow?: boolean;
  /** Explicit retry — still refuses if a job is already QUEUED/RUNNING. */
  forceRetry?: boolean;
  /** Night-batch / settings run: skip READY and in-flight unless forceRetry. */
  skipDuplicates?: boolean;
}): Promise<{ enqueued: boolean; reason: string; jobId?: number }> {
  if (!(await isFeatureEnabledServer(AI_MASTER_FLAG))) return { enqueued: false, reason: "master flag off" };
  const cfg = await getSchedulerConfig();
  const modalityMode = await getModalityMode(opts.modality);

  const skipDupes = opts.skipDuplicates !== false;
  if (skipDupes) {
    const dup = await duplicateEnqueueReason(opts.studyInstanceUid, { forceRetry: opts.forceRetry });
    if (dup) return { enqueued: false, reason: dup };
  }

  if (opts.forceRetry) {
    const latest = await findLatestShadowJob(opts.studyInstanceUid);
    if (latest && (latest.status === "abandoned" || latest.status === "failed")) {
      const ok = await markJobRetryable(latest.id);
      if (ok) {
        await markWorklistPending(opts.studyInstanceUid);
        return { enqueued: true, reason: "retried existing job", jobId: latest.id };
      }
    }
  }

  // "unchanged" = a manifest already exists for the current snapshot content.
  const isUnchanged = opts.forceRetry ? false : await hasCurrentManifest(opts.studyInstanceUid);
  const now = nowMinutesLocal();
  let decision = decideScheduling(
    {
      modalityMode,
      priority: opts.priority ?? "routine",
      nowMinutes: now,
      isFinalized: opts.isFinalized ?? false,
      isUnchanged,
      manualRequest: opts.manualRequest,
    },
    cfg,
  );
  // Night cron: force-enqueue anything already classified for night_batch
  // (including immediate studies deferred during quiet hours).
  if (
    !decision.enqueue
    && opts.forceNightWindow
    && decision.mode === "night_batch"
    && modalityMode !== "disabled"
    && modalityMode !== "manual"
  ) {
    decision = { enqueue: true, mode: "night_batch", reason: "night batch force (deferred study)" };
  }
  if (!decision.enqueue) return { enqueued: false, reason: decision.reason };

  // Concurrency is enforced at CLAIM time (runRadiologyJobTick concurrencyByType),
  // not at enqueue — overnight MRI must queue 8–10 studies and run them one-by-one.

  const radiologyStudyId = await resolveRadiologyStudyId({ studyInstanceUid: opts.studyInstanceUid });
  const res = await enqueueAiShadowJob({
    studyInstanceUid: opts.studyInstanceUid,
    radiologyStudyId,
    modality: opts.modality ?? null,
    arrivalSignature: opts.arrivalSignature ?? (opts.forceNightWindow ? "overnight" : `${decision.mode}:${opts.manualRequest ? "manual" : "auto"}`),
  });
  if (!res.created && res.id > 0) {
    const existing = await getRadiologyJobById(res.id);
    if (existing && (existing.status === "abandoned" || existing.status === "failed")) {
      await markJobRetryable(existing.id);
    }
  }
  await markWorklistPending(opts.studyInstanceUid);
  return { enqueued: true, reason: decision.reason, jobId: res.id };
}

/**
 * Hook for DICOM intake (Orthanc StableStudy / internal studies POST).
 * Fire-and-forget safe — never throws to the intake caller.
 */
export async function scheduleStudyOnDicomArrival(opts: {
  studyInstanceUid: string;
  modality?: string | null;
  priority?: Priority;
}): Promise<{ enqueued: boolean; reason: string }> {
  try {
    if (!opts.studyInstanceUid) return { enqueued: false, reason: "missing studyInstanceUid" };
    const latest = await findLatestShadowJob(opts.studyInstanceUid);
    const noDicomAbandoned = latest?.status === "abandoned"
      && /no dicom instances found/i.test(latest.failureReason ?? "");
    const res = await scheduleStudy({
      studyInstanceUid: opts.studyInstanceUid,
      modality: opts.modality,
      priority: opts.priority ?? "routine",
      arrivalSignature: `dicom-arrival:${Date.now()}`,
      // DICOM is stable now — enqueue even outside the night window and revive
      // jobs that were abandoned while images were still transferring.
      forceNightWindow: true,
      forceRetry: noDicomAbandoned,
    });
    if (res.enqueued) {
      logger.info({ uid: opts.studyInstanceUid, modality: opts.modality, reason: res.reason }, "AI draft scheduled on DICOM arrival");
    }
    return { enqueued: res.enqueued, reason: res.reason };
  } catch (err) {
    logger.warn({ err, uid: opts.studyInstanceUid }, "AI draft schedule on DICOM arrival failed");
    return { enqueued: false, reason: err instanceof Error ? err.message : "schedule failed" };
  }
}

async function hasCurrentManifest(studyInstanceUid: string): Promise<boolean> {
  const [row] = await db
    .select({ id: aiProcessingManifestsTable.id })
    .from(aiProcessingManifestsTable)
    .where(eq(aiProcessingManifestsTable.studyInstanceUid, studyInstanceUid))
    .limit(1);
  return !!row;
}

async function overnightModalitySet(): Promise<Set<string>> {
  const policies = await getModalityPolicies();
  return new Set(
    policies
      .filter((p) => p.mode === "night_batch")
      .map((p) => normalizeAiModality(p.modality)),
  );
}

interface NightBatchCandidate {
  uid: string;
  modality: string | null;
  aiDraftStatus: string;
  studyDate: string | null;
  createdAt: Date | null;
}

async function collectNightBatchCandidates(overnight: Set<string>, scanLimit: number): Promise<NightBatchCandidate[]> {
  const candidates: NightBatchCandidate[] = [];
  const seen = new Set<string>();

  const wlRows = await db
    .select({
      uid: radiologyWorklistTable.studyInstanceUID,
      modality: radiologyWorklistTable.modality,
      aiDraftStatus: radiologyWorklistTable.aiDraftStatus,
      studyDate: radiologyWorklistTable.studyDate,
      createdAt: radiologyWorklistTable.createdAt,
    })
    .from(radiologyWorklistTable)
    .where(sql`${radiologyWorklistTable.studyInstanceUID} IS NOT NULL`)
    .orderBy(desc(radiologyWorklistTable.createdAt))
    .limit(scanLimit);

  for (const r of wlRows) {
    if (!r.uid || seen.has(r.uid)) continue;
    const mod = normalizeAiModality(r.modality ?? "");
    if (!overnight.has(mod)) continue;
    seen.add(r.uid);
    candidates.push({
      uid: r.uid,
      modality: r.modality,
      aiDraftStatus: (r.aiDraftStatus ?? "NONE").toUpperCase(),
      studyDate: r.studyDate,
      createdAt: r.createdAt,
    });
  }

  const incoming = await db
    .select({ uid: dicomIncomingStudiesTable.studyInstanceUID, modality: dicomIncomingStudiesTable.modality })
    .from(dicomIncomingStudiesTable)
    .leftJoin(studySnapshotsTable, eq(studySnapshotsTable.studyInstanceUid, dicomIncomingStudiesTable.studyInstanceUID))
    .where(and(eq(dicomIncomingStudiesTable.transferStatus, "complete"), isNull(studySnapshotsTable.id)))
    .limit(Math.min(scanLimit, 200));

  for (const r of incoming) {
    if (!r.uid || seen.has(r.uid)) continue;
    const mod = normalizeAiModality(r.modality ?? "");
    if (!overnight.has(mod)) continue;
    seen.add(r.uid);
    candidates.push({
      uid: r.uid,
      modality: r.modality,
      aiDraftStatus: "NONE",
      studyDate: null,
      createdAt: null,
    });
  }
  return candidates;
}

function applyStudyAgeWindow<T extends { studyDate: string | null; createdAt: Date | null }>(
  rows: T[],
  cfg: Awaited<ReturnType<typeof getSchedulerConfig>>,
): T[] {
  return rows.filter((r) => isStudyInAgeWindow({
    window: cfg.studyAgeWindow,
    studyDate: r.studyDate,
    createdAt: r.createdAt,
    customFrom: cfg.studyAgeCustomFrom,
    customTo: cfg.studyAgeCustomTo,
  }));
}

export interface NightBatchPreview {
  overnightModalities: string[];
  studyAgeWindow: string;
  eligible: number;
  alreadyReady: number;
  alreadyQueuedOrRunning: number;
  previouslyError: number;
  newEligible: number;
  skippedWindow?: boolean;
}

async function classifyNightCandidates(candidates: NightBatchCandidate[]): Promise<{
  eligible: NightBatchCandidate[];
  alreadyReady: number;
  alreadyQueuedOrRunning: number;
  previouslyError: number;
  newEligible: NightBatchCandidate[];
}> {
  const eligible = candidates;
  let alreadyReady = 0;
  let alreadyQueuedOrRunning = 0;
  let previouslyError = 0;
  const newEligible: NightBatchCandidate[] = [];
  for (const c of eligible) {
    const dup = await duplicateEnqueueReason(c.uid);
    if (dup === "already READY") {
      alreadyReady++;
      continue;
    }
    if (dup?.startsWith("already ")) {
      alreadyQueuedOrRunning++;
      continue;
    }
    if (c.aiDraftStatus === "ERROR") {
      previouslyError++;
      continue;
    }
    newEligible.push(c);
  }
  return { eligible, alreadyReady, alreadyQueuedOrRunning, previouslyError, newEligible };
}

/** Preview counts for Settings → Run batch, without enqueueing. */
export async function previewNightBatch(): Promise<NightBatchPreview> {
  if (!(await isFeatureEnabledServer(AI_MASTER_FLAG))) {
    return {
      overnightModalities: [], studyAgeWindow: "all",
      eligible: 0, alreadyReady: 0, alreadyQueuedOrRunning: 0, previouslyError: 0, newEligible: 0,
    };
  }
  const cfg = await getSchedulerConfig();
  const overnight = await overnightModalitySet();
  if (overnight.size === 0) {
    return {
      overnightModalities: [], studyAgeWindow: cfg.studyAgeWindow,
      eligible: 0, alreadyReady: 0, alreadyQueuedOrRunning: 0, previouslyError: 0, newEligible: 0,
    };
  }
  const raw = await collectNightBatchCandidates(overnight, 800);
  const inWindow = applyStudyAgeWindow(raw, cfg);
  const classified = await classifyNightCandidates(inWindow);
  return {
    overnightModalities: [...overnight],
    studyAgeWindow: cfg.studyAgeWindow,
    eligible: classified.eligible.length,
    alreadyReady: classified.alreadyReady,
    alreadyQueuedOrRunning: classified.alreadyQueuedOrRunning,
    previouslyError: classified.previouslyError,
    newEligible: classified.newEligible.length,
  };
}

/** Night / scheduled batch: enqueue worklist + incoming studies still needing drafts. */
export async function runNightBatch(
  limit = 50,
  opts: { forceOutsideWindow?: boolean; onlyNew?: boolean } = {},
): Promise<{
  considered: number;
  enqueued: number;
  skippedWindow?: boolean;
  overnightModalities: string[];
  skippedReady?: number;
  skippedInFlight?: number;
  preview?: NightBatchPreview;
}> {
  if (!(await isFeatureEnabledServer(AI_MASTER_FLAG))) {
    return { considered: 0, enqueued: 0, overnightModalities: [] };
  }
  const cfg = await getSchedulerConfig();
  if (cfg.overnightOps?.paused) {
    return {
      considered: 0,
      enqueued: 0,
      overnightModalities: [],
      skippedWindow: true,
      preview: undefined,
    };
  }
  if (!opts.forceOutsideWindow && !isWithinNightWindow(nowMinutesLocal(), cfg)) {
    return { considered: 0, enqueued: 0, skippedWindow: true, overnightModalities: [] };
  }

  const overnight = await overnightModalitySet();
  if (overnight.size === 0) {
    return { considered: 0, enqueued: 0, overnightModalities: [] };
  }

  const raw = await collectNightBatchCandidates(overnight, Math.max(limit * 8, 200));
  const candidates = applyStudyAgeWindow(raw, cfg);
  const classified = await classifyNightCandidates(candidates);

  const toEnqueue = opts.onlyNew
    ? classified.newEligible
    : [
        ...classified.newEligible,
        ...candidates.filter((c) => c.aiDraftStatus === "ERROR"),
      ];

  let considered = 0;
  let enqueued = 0;
  let skippedReady = 0;
  let skippedInFlight = 0;
  for (const r of toEnqueue) {
    considered++;
    if (enqueued >= limit) break;
    const res = await scheduleStudy({
      studyInstanceUid: r.uid,
      modality: r.modality,
      arrivalSignature: "overnight",
      forceNightWindow: true,
      forceRetry: r.aiDraftStatus === "ERROR",
      skipDuplicates: true,
    });
    if (res.enqueued) enqueued++;
    else if (res.reason === "already READY") skippedReady++;
    else if (res.reason.startsWith("already ")) skippedInFlight++;
  }
  return {
    considered,
    enqueued,
    overnightModalities: [...overnight],
    skippedReady,
    skippedInFlight,
    preview: {
      overnightModalities: [...overnight],
      studyAgeWindow: cfg.studyAgeWindow,
      eligible: classified.eligible.length,
      alreadyReady: classified.alreadyReady,
      alreadyQueuedOrRunning: classified.alreadyQueuedOrRunning,
      previouslyError: classified.previouslyError,
      newEligible: classified.newEligible.length,
    },
  };
}

/** Scheduled Reprocessing: re-enqueue recent studies; the pipeline's inputHash
 *  dedup makes it a no-op unless model/prompt/pack/rules versions changed. */
export async function runScheduledReprocessing(limit = 50): Promise<{
  considered: number;
  enqueued: number;
  // A count, not a flag: `skippedWindow` is taken by runNightBatch for "didn't run at all".
  refusedByAgeWindow: number;
  studyAgeWindow: string;
}> {
  if (!(await isFeatureEnabledServer(AI_MASTER_FLAG))) {
    return { considered: 0, enqueued: 0, refusedByAgeWindow: 0, studyAgeWindow: "all" };
  }
  const cfg = await getSchedulerConfig();
  const rows = await db
    .select({
      uid: aiProcessingManifestsTable.studyInstanceUid,
      createdAt: aiProcessingManifestsTable.createdAt,
    })
    .from(aiProcessingManifestsTable)
    .orderBy(desc(aiProcessingManifestsTable.createdAt))
    .limit(limit);
  // The weekly reprocess enqueue used to ignore the Study age window, so it kept
  // admitting rows the drain is not allowed to claim — a backlog that grows while
  // the worker correctly idles. Filter at the door, and report the count.
  const { uids, considered, refusedByAgeWindow } = selectReprocessAdmissions(rows, {
    window: cfg.studyAgeWindow,
    customFrom: cfg.studyAgeCustomFrom,
    customTo: cfg.studyAgeCustomTo,
  });
  let enqueued = 0;
  for (const uid of uids) {
    const res = await scheduleStudy({
      studyInstanceUid: uid,
      manualRequest: true,
      arrivalSignature: "reprocess",
      skipDuplicates: false,
    });
    if (res.enqueued) enqueued++;
  }
  return {
    considered,
    enqueued,
    refusedByAgeWindow,
    studyAgeWindow: cfg.studyAgeWindow,
  };
}

/** Learning aggregation: summarize radiologist feedback (no auto-retrain). */
export async function runLearningAggregation(): Promise<Record<string, number>> {
  const rows = await db
    .select({ action: aiDraftFeedbackTable.action, count: sql<number>`count(*)::int` })
    .from(aiDraftFeedbackTable)
    .groupBy(aiDraftFeedbackTable.action);
  return Object.fromEntries(rows.map((r) => [r.action, r.count]));
}

/** Queue dashboard — reuses the existing job-engine counters, AI-scoped. */
export async function getAiQueueDashboard() {
  const backlog = await jobBacklogCounts([AI_SHADOW_PIPELINE_JOB]);
  const deadLetter = await listDeadLetterJobs([AI_SHADOW_PIPELINE_JOB]);
  const running = await db
    .select({ id: dicomRetryQueueTable.id, status: dicomRetryQueueTable.status, entityId: dicomRetryQueueTable.entityId })
    .from(dicomRetryQueueTable)
    .where(and(eq(dicomRetryQueueTable.operationType, AI_SHADOW_PIPELINE_JOB), inArray(dicomRetryQueueTable.status, ["running", "pending", "retrying"])));
  return { backlog, running, deadLetter };
}

/** Cancel queued (pending/retrying) AI jobs only — never a running Ollama claim. */
export async function cancelAiJob(jobId: number): Promise<boolean> {
  const result = await cancelQueuedShadowJobs([jobId]);
  return result.cancelled === 1;
}

export async function cancelQueuedOvernightJobs(jobIds: number[]) {
  return cancelQueuedShadowJobs(jobIds);
}

export async function retryOvernightJobs(jobIds: number[]) {
  return retryShadowJobs(jobIds);
}

/** Queue selected worklist studies onto the existing shadow pipeline. */
export async function queueSelectedStudies(opts: {
  studyInstanceUids: string[];
  modalities?: Record<string, string | null>;
  retry?: boolean;
}): Promise<{ queued: number; skipped: Array<{ uid: string; reason: string }> }> {
  const skipped: Array<{ uid: string; reason: string }> = [];
  let queued = 0;
  for (const uid of opts.studyInstanceUids) {
    const res = await scheduleStudy({
      studyInstanceUid: uid,
      modality: opts.modalities?.[uid] ?? null,
      manualRequest: true,
      forceRetry: Boolean(opts.retry),
      skipDuplicates: true,
      arrivalSignature: opts.retry ? "overnight-retry" : "overnight",
    });
    if (res.enqueued) queued++;
    else skipped.push({ uid, reason: res.reason });
  }
  return { queued, skipped };
}

export async function attachOvernightAiToWorklist<T extends {
  studyInstanceUID?: string | null;
  aiDraftStatus?: string | null;
  createdAt?: Date | string | null;
}>(rows: T[]) {
  const enriched = await enrichWorklistOvernightAi(rows);
  return enriched.sort((a, b) => compareOvernightDraftRows(
    {
      displayStatus: a.overnightAi.displayStatus,
      completedAt: a.overnightAi.completedAt,
      startedAt: a.overnightAi.startedAt,
      lastAttemptAt: a.overnightAi.lastAttemptAt,
      queuePosition: a.overnightAi.queuePosition,
      queuedAt: a.overnightAi.queuedAt,
      jobId: a.overnightAi.jobId,
      createdAt: a.createdAt instanceof Date ? a.createdAt.toISOString() : a.createdAt ?? null,
    },
    {
      displayStatus: b.overnightAi.displayStatus,
      completedAt: b.overnightAi.completedAt,
      startedAt: b.overnightAi.startedAt,
      lastAttemptAt: b.overnightAi.lastAttemptAt,
      queuePosition: b.overnightAi.queuePosition,
      queuedAt: b.overnightAi.queuedAt,
      jobId: b.overnightAi.jobId,
      createdAt: b.createdAt instanceof Date ? b.createdAt.toISOString() : b.createdAt ?? null,
    },
  ));
}

/**
 * What the drafts of the last `windowHours` say about the lane, counted in the
 * database so the answer does not depend on how many studies a night produces.
 *
 * `studyInstanceUids` scopes the count to named studies. The panel reads the
 * whole window; a caller that wants an exact number for the drafts it just wrote
 * needs the filter, because every suite in this repo shares one database and an
 * unscoped count also sees the rows somebody else wrote.
 */
export async function readOvernightDraftYield(
  windowHours = 24,
  studyInstanceUids?: string[],
): Promise<DraftYield> {
  const since = new Date(Date.now() - windowHours * 3_600_000);
  const att = aiShadowDraftsTable.draftJson;
  const scoped = studyInstanceUids && studyInstanceUids.length > 0
    ? and(gte(aiShadowDraftsTable.createdAt, since), inArray(aiShadowDraftsTable.studyInstanceUid, studyInstanceUids))
    : gte(aiShadowDraftsTable.createdAt, since);
  const [row] = await db
    .select({
      drafts: sql<number>`count(*)::int`,
      attested: sql<number>`count(*) filter (where ${att} ? 'attestation')::int`,
      validated: sql<number>`count(*) filter (where ${aiShadowDraftsTable.validated})::int`,
      skippedValidation: sql<number>`count(*) filter (where ${att} -> 'attestation' ->> 'validationRan' = 'false')::int`,
      noUsableText: sql<number>`count(*) filter (where ${att} -> 'attestation' ->> 'validationRan' = 'true' and ${att} -> 'attestation' ->> 'usableDraft' = 'false')::int`,
      inconsistent: sql<number>`count(*) filter (where ${aiShadowDraftsTable.validated} and (
        not (${att} ? 'attestation')
        or coalesce((${att} -> 'attestation' ->> 'validationRan')::boolean, false) = false
        or coalesce((${att} -> 'attestation' ->> 'usableDraft')::boolean, false) = false
      ))::int`,
    })
    .from(aiShadowDraftsTable)
    .where(scoped);
  return classifyOvernightDraftYield(
    {
      drafts: row?.drafts ?? 0,
      attested: row?.attested ?? 0,
      validated: row?.validated ?? 0,
      skippedValidation: row?.skippedValidation ?? 0,
      noUsableText: row?.noUsableText ?? 0,
      inconsistent: row?.inconsistent ?? 0,
    },
    windowHours,
  );
}

/**
 * Which model binary the overnight lane is running, against the binaries its drafts
 * recorded. Counted in the database for the same reason the yield is: the answer
 * must not depend on how many studies a night produces.
 *
 * `endpointUrl` is passed in rather than resolved here, so the question is asked of
 * the endpoint the lane will actually use (`effectiveInferenceEndpoint`) and not of
 * `OLLAMA_BASE_URL`, which on the clinic box can name a different machine. A probe
 * failure arrives as a null digest and reads as BOX_SILENT, never as an error: the
 * panel's job is to say what is known, and an unreachable box is one of the answers.
 *
 * `probeDigest` is the test seam — the cached reader itself hits the network.
 */
export async function readOvernightModelProvenance(options: {
  tag: string;
  endpointUrl: string | null;
  windowHours?: number;
  studyInstanceUids?: string[];
  probeDigest?: (endpointUrl: string | null, model: string) => Promise<string | null>;
}): Promise<ModelProvenance> {
  const windowHours = options.windowHours ?? 24;
  const tag = (options.tag || "").trim();
  const since = new Date(Date.now() - windowHours * 3_600_000);
  const digestCol = aiShadowDraftsTable.modelDigest;
  const hasDigest = and(sql`${digestCol} is not null`, sql`${digestCol} <> ''`);
  const scoped = options.studyInstanceUids && options.studyInstanceUids.length > 0
    ? and(gte(aiShadowDraftsTable.createdAt, since), inArray(aiShadowDraftsTable.studyInstanceUid, options.studyInstanceUids))
    : gte(aiShadowDraftsTable.createdAt, since);

  const [agg] = await db
    .select({
      drafts: sql<number>`count(*)::int`,
      rowsWithDigest: sql<number>`count(*) filter (where ${hasDigest})::int`,
      distinctDigests: sql<number>`count(distinct ${digestCol}) filter (where ${hasDigest})::int`,
    })
    .from(aiShadowDraftsTable)
    .where(scoped);

  // `id` breaks a created_at tie so "newest" is one row, not whichever the planner
  // returns first when a night writes two drafts in the same second.
  const [newest] = await db
    .select({ modelDigest: digestCol, createdAt: aiShadowDraftsTable.createdAt })
    .from(aiShadowDraftsTable)
    .where(scoped)
    .orderBy(desc(aiShadowDraftsTable.createdAt), desc(aiShadowDraftsTable.id))
    .limit(1);

  let currentDigest: string | null = null;
  if (tag) {
    const probe = options.probeDigest ?? ((endpoint, model) => cachedOllamaModelDigest(endpoint, model));
    currentDigest = await probe(options.endpointUrl, tag);
  }

  return classifyOvernightModelProvenance(
    {
      tag,
      drafts: agg?.drafts ?? 0,
      rowsWithDigest: agg?.rowsWithDigest ?? 0,
      distinctDigests: agg?.distinctDigests ?? 0,
      lastDraftDigest: newest?.modelDigest ?? null,
      lastDraftAt: newest?.createdAt ?? null,
      currentDigest,
    },
    windowHours,
  );
}

/** Compact overnight diagnostics — consumer heartbeat + queue truth, not Ollama health. */
export async function getOvernightDiagnostics() {
  let cfg = DEFAULT_SCHEDULER;
  let configError: string | null = null;
  try {
    cfg = await getSchedulerConfig();
  } catch (err) {
    configError = err instanceof Error ? err.message : String(err);
    logger.warn({ err }, "overnight diagnostics: scheduler config unreadable — using defaults");
  }
  const nowMin = nowMinutesLocal();
  const nightWindow = isWithinNightWindow(nowMin, cfg);
  const schedulersOn = process.env.ENABLE_SCHEDULERS === "1" || process.env.ENABLE_SCHEDULERS === "true";
  let stats = {
    queueDepth: 0,
    running: 0,
    abandoned: 0,
    staleRunning: 0,
    oldestQueuedAt: null as string | null,
    lastSuccessfulDraftAt: null as string | null,
    lastError: null as string | null,
    lastErrorAt: null as string | null,
    topAbandonedReasons: [] as Array<{ reason: string; count: number }>,
  };
  let dueAi = 0;
  let composition: Awaited<ReturnType<typeof shadowQueueComposition>> | null = null;
  let claimPreview: Awaited<ReturnType<typeof peekOvernightAiClaim>> | null = null;
  let heldLegacyPending = 0;
  let heldLegacyRetrying = 0;
  let eligiblePending = 0;
  let eligibleRetrying = 0;
  let outOfWindowPending = 0;
  let outOfWindowRetrying = 0;
  let claimWindowLabel = "";
  let legacyHoldState: "HELD" | "RELEASED" | "unknown" = "unknown";
  try {
    stats = await overnightQueueStats();
    dueAi = await countDueJobs(AI_SHADOW_PIPELINE_JOB);
    composition = await shadowQueueComposition();
    try {
      const { getOvernightQueueClassification } = await import("./overnightQueueClassification");
      const c = await getOvernightQueueClassification();
      heldLegacyPending = c.heldLegacyPending;
      heldLegacyRetrying = c.heldLegacyRetrying;
      eligiblePending = c.eligiblePending;
      eligibleRetrying = c.eligibleRetrying;
      outOfWindowPending = c.outOfWindowPending;
      outOfWindowRetrying = c.outOfWindowRetrying;
      claimWindowLabel = c.claimWindowLabel;
      legacyHoldState = c.held ? "HELD" : "RELEASED";
      // dueNow for health = what the drain may actually claim: the hold and the
      // study-age window both remove rows, and counting them here would make an
      // intentional exclusion look like a stalled worker.
      dueAi = c.eligibleDue;
      claimPreview = await peekOvernightAiClaim({ preferNewest: false, claimWindow: c.claimWindow });
    } catch {
      claimPreview = await peekOvernightAiClaim({ preferNewest: false });
    }
  } catch (err) {
    logger.warn({ err }, "overnight diagnostics: queue stats unreadable");
  }
  const hb = getRadiologyJobConsumerHeartbeat();
  const consumer = deriveRadiologyJobConsumerHealth(hb, {
    queueDepth: stats.queueDepth,
    running: stats.running,
    nightWindow,
    eligibleDueAi: eligiblePending + eligibleRetrying,
    heldLegacyDue: heldLegacyPending + heldLegacyRetrying,
    outOfWindowDue: outOfWindowPending + outOfWindowRetrying,
    claimWindowLabel: claimWindowLabel || undefined,
  });
  const peak = isClinicPeakHours();
  let localAiReachable = false;
  let localAiError: string | null = null;
  let model = CANONICAL_LOCAL_CHAT_VISION_MODEL;
  let canonicalClinicEndpoint: string | null = null;
  let providerMirrorEndpoint: string | null = null;
  let effectiveInferenceEndpoint: string | null = null;
  let providerMirrorStatus: "in_sync" | "STALE MIRROR — ignored" | "unavailable" = "unavailable";
  try {
    const runtime = await resolveLocalAiRuntime();
    model = runtime.localChatVisionModel;
    canonicalClinicEndpoint = runtime.ollamaBaseUrl;
    const probe = await probeOllamaReachable(runtime.ollamaBaseUrl);
    localAiReachable = probe.reachable;
    localAiError = probe.error ?? null;
    try {
      providerMirrorEndpoint = (await getProviderEndpointUrl("ollama"))?.replace(/\/$/, "") || null;
    } catch {
      providerMirrorEndpoint = null;
    }
    const effective = await resolveOllamaInferenceEndpoint();
    effectiveInferenceEndpoint = effective.endpointUrl;
    const clinicNorm = normalizeOllamaEndpointUrl(canonicalClinicEndpoint || "").toLowerCase();
    const mirrorNorm = providerMirrorEndpoint
      ? normalizeOllamaEndpointUrl(providerMirrorEndpoint).toLowerCase()
      : null;
    if (!mirrorNorm) {
      providerMirrorStatus = "unavailable";
    } else if (mirrorNorm === clinicNorm) {
      providerMirrorStatus = "in_sync";
    } else {
      providerMirrorStatus = "STALE MIRROR — ignored";
    }
  } catch (err) {
    localAiError = err instanceof Error ? err.message : String(err);
  }
  // The clinical question the rest of this payload cannot answer: did any draft
  // come out validated. Best-effort, because a panel that cannot say must still
  // load — a red screen here would hide the queue it is there to watch.
  let draftYield: DraftYield | null = null;
  try {
    draftYield = await readOvernightDraftYield(24);
  } catch (err) {
    logger.warn({ err }, "overnight diagnostics: draft yield unreadable");
  }
  // Which binary the drafts came from, and whether it is still that one. Probed
  // against the endpoint the lane would use; a null digest is a verdict (BOX_SILENT),
  // not a failure, so an unreachable box reads as unproven instead of unchanged.
  let modelProvenance: ModelProvenance | null = null;
  try {
    modelProvenance = await readOvernightModelProvenance({
      tag: model,
      endpointUrl: effectiveInferenceEndpoint,
      windowHours: 24,
    });
  } catch (err) {
    logger.warn({ err }, "overnight diagnostics: model provenance unreadable");
  }
  return {
    timezone: "Asia/Kolkata",
    scheduler: schedulersOn ? "running" : "not_running",
    nightWindow: nightWindow ? "active" : "inactive",
    nightWindowHours: `${cfg.nightStart}–${cfg.nightEnd} IST`,
    clinicPeak: peak ? "active" : "inactive",
    clinicPeakHours: clinicPeakHoursLabel(),
    worker: consumer.status,
    workerDetail: consumer.detail,
    localAi: localAiReachable ? "reachable" : "unreachable",
    localAiError,
    model,
    canonicalClinicEndpoint,
    providerMirrorEndpoint,
    effectiveInferenceEndpoint,
    providerMirrorStatus,
    ollamaRuntimeBinderBound: isOllamaRuntimeEndpointResolverBound(),
    concurrency: cfg.maxConcurrentJobs,
    queueDepth: stats.queueDepth,
    running: stats.running,
    abandoned: stats.abandoned,
    dueNow: dueAi,
    heldLegacyPending,
    heldLegacyRetrying,
    eligiblePending,
    eligibleRetrying,
    outOfWindowPending,
    outOfWindowRetrying,
    claimWindowLabel,
    legacyHoldState,
    staleRunning: stats.staleRunning,
    oldestQueuedAt: stats.oldestQueuedAt,
    lastSuccessfulDraftAt: stats.lastSuccessfulDraftAt,
    draftYield,
    modelProvenance,
    lastError: stats.lastError,
    lastErrorAt: stats.lastErrorAt,
    lastHeartbeat: hb.lastCronTickAt,
    lastPoll: hb.lastTickAt,
    lastClaimedJob: hb.lastClaimedJobId,
    lastClaimedAt: hb.lastClaimAt,
    lastRan: hb.lastRan,
    lastOutcome: hb.lastOutcome,
    lastCompletedDraft: stats.lastSuccessfulDraftAt,
    currentJob: stats.running > 0 ? hb.lastClaimedJobId : null,
    topAbandonedReasons: stats.topAbandonedReasons,
    studyAgeWindow: cfg.studyAgeWindow,
    configError,
    composition,
    claimPreview,
    firstStop: describeOvernightFirstStop({
      consumer: consumer.status,
      registered: hb.registered,
      lastCronTickAt: hb.lastCronTickAt,
      lastSkippedReason: hb.lastSkippedReason,
      lastRan: hb.lastRan,
      lastOutcome: hb.lastOutcome,
      lastError: hb.lastError ?? stats.lastError,
      dueNow: dueAi,
      outOfWindowDue: outOfWindowPending + outOfWindowRetrying,
      pending: stats.queueDepth,
      running: stats.running,
      peak,
    }),
    meaning: {
      queueDepth: "dicom_retry_queue rows with operation_type=ai_shadow_pipeline and status pending|retrying (all ages/modalities)",
      dueNow: "eligible (post–legacy-hold and post–study-age-window) pending|retrying jobs that are due now — exactly what the drain may claim",
      heldLegacyPending: "pre-cutover pending rows excluded from claim (intentional hold)",
      heldLegacyRetrying: "pre-cutover retrying rows excluded from claim (intentional hold)",
      outOfWindowPending: "pending rows older than the study age window — queued, but the drain will not claim them until the window is widened",
      outOfWindowRetrying: "retrying rows older than the study age window",
      eligiblePending: "claimable pending rows (post-cutover, in window, or allowlisted)",
      eligibleRetrying: "claimable retrying rows (post-cutover, in window, or allowlisted)",
      worklistQueued: "Overnight AI Drafts filter: worklist rows in the selected age chip whose latest shadow job maps to QUEUED (not the full backlog)",
    },
  };
}

function describeOvernightFirstStop(input: {
  consumer: string;
  registered: boolean;
  lastCronTickAt: string | null;
  lastSkippedReason: string | null;
  lastRan: number;
  lastOutcome: string | null;
  lastError: string | null;
  dueNow: number;
  outOfWindowDue: number;
  pending: number;
  running: number;
  peak: boolean;
}): string {
  if (!input.registered) return "consumer_not_registered_in_this_api_process";
  if (input.running > 0) return "none_job_running";
  // Same order the drain applies them in: the operator pause is read before peak.
  if (input.lastSkippedReason === "overnight_paused") return "operator_paused_overnight_ai";
  if (input.lastSkippedReason === "ops_unreadable_fail_closed") return "ops_controls_unreadable_fail_closed";
  if (input.peak && input.pending > 0) return "clinic_peak_ai_concurrency_0";
  if (!input.lastCronTickAt) return "drain_timer_registered_but_never_polled";
  if (input.consumer === "STALE") return "drain_tick_stale_or_hung";
  if (input.consumer === "STARVED") return "claim_returned_no_row_despite_due_jobs";
  if (input.consumer === "HELD_LEGACY") return "legacy_backlog_held_no_eligible_due";
  // Checked before the backoff case: with the window applied dueNow is 0 too, and
  // "waiting on next_retry_at" would send ops to the wrong setting.
  if (input.consumer === "OUT_OF_WINDOW" || (input.dueNow === 0 && input.outOfWindowDue > 0)) {
    return "study_age_window_excludes_due_jobs";
  }
  if (input.dueNow === 0 && input.pending > 0) return "jobs_waiting_on_next_retry_at_backoff";
  if (input.lastRan > 0 && input.lastOutcome && input.lastOutcome !== "success") {
    return `handler_failed:${(input.lastError ?? input.lastOutcome).slice(0, 120)}`;
  }
  return "none_consumer_polling";
}
