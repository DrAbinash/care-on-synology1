/**
 * Background AI Report Composer job service.
 *
 * Canonical input model (Guard 8): Model B — frozen snapshot is authoritative.
 * Server verifies revision/hashes from the snapshot and against persisted report
 * when present. Worker never re-reads the live editor.
 *
 * Apply is CLIENT-SIDE through Zustand/pathologyPatch (Guard 3) — server only
 * records applied/discarded after client confirms, or marks APPLIED metadata.
 */
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  aiReportComposeJobsTable,
  radiologyWorklistTable,
  patientReportsTable,
  clinicSettingsTable,
  type AiComposeJobKind,
  type AiComposeJobStatus,
} from "@workspace/db/schema";
import { enqueueRadiologyJob } from "../radiologyJobs";
import {
  ComposerInputSnapshotSchema,
  COMPOSER_MAX_SELECTED_KEY_IMAGES,
  decodeImageConsentEnvelope,
  decodeRagOverrideEnvelope,
  encodeImageConsentEnvelope,
  encodeRagOverrideEnvelope,
  type ComposerInputSnapshot,
  type ImageConsentContract,
  type RagOverrideContract,
  type TrackedChange,
  withJobEnvelopes,
} from "./types";
import { computeSnapshotHashes, dedupeObservations, isComposeJobStale, requestScopeOf, summarizeSources, type ComposerRequestScope } from "./snapshot";
import { resolveComposeIntent } from "./composeIntent";
import { runReportComposer } from "./composeEngine";
import {
  recordImageSendAudit,
  resolveAuditLocality,
  type ImageSendEndpointLocality,
} from "../ai/imageSendAudit";
import { resolveAiSecurityPolicy } from "../ai/aiSecurityPolicy";
import { validateComposerOutput } from "./validateOutput";
import { buildTrackedChanges } from "./trackedChanges";
import {
  resolveVerifiedComposeIdentity,
  verifyComposeJobIdentity,
  verifyComposeSourceIdentities,
  isFinalizedReportStatus,
  type ComposeStudyRefs,
  type VerifiedComposeSource,
} from "./composeIdentity";
import {
  captureComposeBaseline,
  verifyComposeDurabilityTx,
  type ComposeAcceptedField,
} from "./composePersistence";

export const AI_REPORT_COMPOSE_JOB = "ai_report_compose";

function executeComposeRows<T>(res: unknown): T[] {
  const withRows = res as { rows?: T[] };
  if (Array.isArray(withRows.rows)) return withRows.rows;
  return Array.isArray(res) ? (res as T[]) : [];
}

const ACTIVE = ["QUEUED", "COMPOSING"] as const;
const TERMINAL_FOR_DEDUPE = ["QUEUED", "COMPOSING"] as const;

export type EnqueueComposeArgs = {
  snapshot: unknown;
  jobKind?: AiComposeJobKind;
  createdBy?: string;
  createdByStaffId?: number | null;
  /** Optional client hint of persisted report content hash — verified server-side. */
  persistedContentToken?: string | null;
  /**
   * PER-JOB REFERENCE-KNOWLEDGE OVERRIDE, already resolved AND authorized against the staff session
   * by the route (`resolveRagOverride`). This service does not decide whether the caller may ask —
   * it stores the answer, because the run happens later, in a worker, with no session on it.
   * Omitted, or a contract that says nothing was asked, stores nothing: the job is the one that
   * shipped before this field existed.
   */
  ragOverride?: RagOverrideContract;
  /**
   * PER-REQUEST CLOUD-IMAGE CONSENT, resolved AND session-stamped by the route
   * (`resolveImageConsent`). Like `ragOverride`, this service stores the answer
   * because the run happens later, in a worker, with no session on it. Honored
   * only on SELECTED_IMAGES jobs that carry key images: a text-only job egresses
   * no pixels, so recording a consent for one would be noise on the row.
   */
  imageConsent?: ImageConsentContract;
  /**
   * `"auto"` = CARE, not the radiologist, picked the drafting mode for this
   * request (the reporting screen's unified button). The value is read from the
   * request but decided here: an absent or unrecognized hint stays `explicit`,
   * because a workstation must not be able to hand the server its clinical
   * judgement by forgetting a field, and the server's own answer is what the job
   * row carries.
   */
  modeSourceHint?: unknown;
  /**
   * `"auto"` = no human pressed a button; CARE proposed this draft because the
   * clinic switched Auto compose on. Nothing downstream re-derives it, and the
   * clinic setting is re-read HERE — at the HTTP boundary, while a session still
   * exists — because the worker that runs the job has none.
   */
  dispatchHint?: unknown;
};

export type EnqueueComposeResult =
  | { ok: true; jobId: number; deduped: boolean; status: string; reportRevision: string; inputHash: string; sources: Record<string, number>; ragOverride?: RagOverrideContract }
  | { ok: false; error: string; code?: string };

function priorityForKind(kind: AiComposeJobKind): number {
  // Lower number = higher priority in our table; claim order uses this + FIFO.
  // selection/section > full compose > overnight (overnight is separate queue lane)
  switch (kind) {
    case "SELECTION_EDIT":
    case "SECTION_EDIT":
    case "REPHRASE":
    case "SHORTEN":
    case "EXPAND":
    case "TRANSLATE":
    // Both are clicked-and-waited-for: the radiologist has a report on screen and
    // asked for it back better. They queue ahead of a bulk FULL_REPORT.
    case "PROFESSIONALIZE":
    case "COMBINE":
    // Structuring a dictation is the same class of click — the radiologist is
    // standing at the keyboard waiting for the rows.
    case "OBSERVATIONS":
      return 10;
    case "IMPRESSION":
      return 20;
    case "FULL_REPORT":
    default:
      return 40;
  }
}

async function loadPersistedReportToken(reportId: number | null | undefined): Promise<{
  status: string | null;
  token: string | null;
  finalized: boolean;
  /** A reportId was supplied but its row could not be read — which is NOT the
   * same as "not finalized". Callers must refuse rather than treat an
   * unreadable report as an open one. */
  unresolved: boolean;
}> {
  if (!reportId) return { status: null, token: null, finalized: false, unresolved: false };
  if (!Number.isInteger(reportId)) return { status: null, token: null, finalized: false, unresolved: true };
  try {
    const [row] = await db
      .select({
        status: patientReportsTable.status,
        impression: patientReportsTable.impression,
        body: patientReportsTable.body,
      })
      .from(patientReportsTable)
      .where(eq(patientReportsTable.id, reportId))
      .limit(1);
    if (!row) return { status: null, token: null, finalized: false, unresolved: true };
    const finalized = isFinalizedReportStatus(row.status);
    const token = createHash("sha256")
      .update(`${row.body ?? ""}\u001e${row.impression ?? ""}`)
      .digest("hex")
      .slice(0, 32);
    return { status: row.status, token, finalized, unresolved: false };
  } catch {
    return { status: null, token: null, finalized: false, unresolved: true };
  }
}

async function getComposerSettings(): Promise<{
  backgroundEnabled: boolean;
  autoCompose: boolean;
  concurrency: number;
  retentionDays: number;
}> {
  try {
    const [row] = await db
      .select({
        backgroundEnabled: clinicSettingsTable.reportComposerBackgroundEnabled,
        autoCompose: clinicSettingsTable.reportComposerAutoCompose,
        concurrency: clinicSettingsTable.reportComposerConcurrency,
        retentionDays: clinicSettingsTable.reportComposerSnapshotRetentionDays,
      })
      .from(clinicSettingsTable)
      .orderBy(desc(clinicSettingsTable.id))
      .limit(1);
    return {
      backgroundEnabled: row?.backgroundEnabled !== false,
      // The opposite default from the row above, on purpose. `backgroundEnabled`
      // gates a feature the clinic has been running for months, so an unread
      // settings row must not switch it off; `autoCompose` starts an AI job that
      // nobody asked for with a keystroke nobody pressed, so an unread settings
      // row must not start one. AI runs only when a human turned it on.
      autoCompose: row?.autoCompose === true,
      concurrency: Math.max(1, Math.min(3, Number(row?.concurrency ?? 1))),
      retentionDays: Math.max(1, Math.min(90, Number(row?.retentionDays ?? 14))),
    };
  } catch {
    return { backgroundEnabled: true, autoCompose: false, concurrency: 1, retentionDays: 14 };
  }
}

export async function enqueueComposeJob(args: EnqueueComposeArgs): Promise<EnqueueComposeResult> {
  const settings = await getComposerSettings();
  if (!settings.backgroundEnabled) {
    return { ok: false, error: "Background report composer is disabled", code: "disabled" };
  }

  const parsed = ComposerInputSnapshotSchema.safeParse(args.snapshot);
  if (!parsed.success) {
    return { ok: false, error: "Invalid composition snapshot", code: "bad_snapshot" };
  }

  const snapshot: ComposerInputSnapshot = {
    ...parsed.data,
    observations: dedupeObservations(parsed.data.observations ?? []),
  };
  const jobKind = (args.jobKind ?? "FULL_REPORT") as AiComposeJobKind;
  snapshot.jobKindHint = jobKind;

  // Normalize / gate AI mode: IMPRESSION + micro-edits are always text-only.
  const textOnlyKinds = new Set([
    "IMPRESSION",
    "SELECTION_EDIT",
    "SECTION_EDIT",
    "REPHRASE",
    "SHORTEN",
    "EXPAND",
    "TRANSLATE",
    // A report is professionalised from the words the radiologist wrote, not from
    // pixels. Left out of this set, a study that still had key images selected
    // would send them to a vision model as part of a "make this more
    // professional" click — a different privacy exposure than the button implies.
    "PROFESSIONALIZE",
    "COMBINE",
    // Structuring a dictation is text transformation, and the brief is explicit
    // that a local model's first role is not independent image interpretation.
    // Without this the same stale `aiMode: "SELECTED_IMAGES"` would put pixels in
    // front of a vision model and call the result an observation proposal.
    "OBSERVATIONS",
  ]);
  if (textOnlyKinds.has(jobKind) || !snapshot.aiMode) {
    snapshot.aiMode = "TEXT_ONLY";
    snapshot.selectedKeyImages = [];
  }

  // ── WHO CHOSE THE MODE, AND WHO CHOSE TO ASK AT ALL ───────────────────────
  // Both answers belong to this service, so both are taken from the enqueue
  // arguments and the client's own copy is dropped. A snapshot that could carry
  // its own `dispatch` would let a workstation label a button press as an
  // automatic proposal — or an automatic proposal as a button press — and the
  // audit row would record the claim rather than the event.
  const modeSource = args.modeSourceHint === "auto" ? "auto" : "explicit";
  const dispatch = args.dispatchHint === "auto" ? "auto" : "manual";
  delete snapshot.modeSource;
  delete snapshot.dispatch;

  if (dispatch === "auto") {
    if (!settings.autoCompose) {
      return {
        ok: false,
        error:
          "Auto compose is switched off in AI Reporting Settings, so this draft was not started.",
        code: "auto_not_enabled",
      };
    }
    if (jobKind !== "FULL_REPORT") {
      // Mode A can only sensibly propose a whole-report draft; an automatic
      // micro-edit would rewrite a selection nobody was looking at.
      return {
        ok: false,
        error: "Auto compose applies to whole-report drafts only.",
        code: "auto_not_applicable",
      };
    }
    // An automatic draft reads text. Frozen key images are chosen by a person,
    // so nobody having chosen them means they are not sent — and the mode is
    // forced rather than merely suggested, because the alternative is a pixel
    // egress decided by a debounce timer.
    snapshot.aiMode = "TEXT_ONLY";
    snapshot.selectedKeyImages = [];
  }

  const intent = resolveComposeIntent(snapshot);
  if (modeSource === "auto" && jobKind === "FULL_REPORT" && dispatch === "manual") {
    // The unified button: CARE answers "what kind of draft does this study
    // need?" from the frozen snapshot, which is the one moment the Mode radio's
    // two choices become one action. An explicit mode selection is a human
    // instruction and is never rewritten here (it still records `intent`, so the
    // row says whether the human and CARE agreed).
    snapshot.aiMode = intent.aiMode;
    if (intent.aiMode === "TEXT_ONLY") snapshot.selectedKeyImages = [];
  }
  snapshot.modeSource = modeSource;
  snapshot.dispatch = dispatch;

  if (
    jobKind === "FULL_REPORT" &&
    intent.basis === "nothing_to_compose" &&
    (modeSource === "auto" || dispatch === "auto")
  ) {
    // Neither prose nor observations nor an image: there is no subject for a model
    // to write about, and a fluent draft over an empty report is the invention this
    // refusal exists to prevent.
    //
    // The gate is on the passes CARE starts for itself, and deliberately not on a
    // human's explicit request. Composing into an empty report is legacy composer
    // behaviour with live contracts of its own (`composePersistence.request.test.ts`
    // 23 and 25 both enqueue `findings: ""` to prove the EMPTY_REPORT_TOKEN
    // baseline and the worklist-mismatch refusal), and legacy AI stays available
    // until something verified replaces it. What is new is that an inference or a
    // timer cannot make that call on someone's behalf: when CARE chose the mode, or
    // when nobody pressed anything, an empty report is refused and named, because
    // "I could not tell what to draft" is an honest answer and a generated normal
    // for a study nobody has written into is not.
    return {
      ok: false,
      // Two refusals with one reason and different evidence. The template case
      // needs naming separately: the radiologist is staring at a Findings box full
      // of text, and "this report has no findings" reads as a malfunction rather
      // than as a statement about who wrote that text.
      error: intent.templateProseOnly
        ? "Nothing to compose yet — this report so far holds only the auto-inserted normal template, with no findings, observations or selected images of its own."
        : "Nothing to compose yet — this report has no findings, observations or selected images for AI to work from.",
      code: "nothing_to_compose",
    };
  }

  if (snapshot.aiMode === "SELECTED_IMAGES") {
    const refs = snapshot.selectedKeyImages ?? [];
    if (refs.length === 0) {
      return {
        ok: false,
        error: "Selected-image drafting requires at least one AI-selected key image.",
        code: "selected_images_empty",
      };
    }
    if (refs.length > COMPOSER_MAX_SELECTED_KEY_IMAGES) {
      return {
        ok: false,
        error: `At most ${COMPOSER_MAX_SELECTED_KEY_IMAGES} key images may be selected for AI.`,
        code: "selected_images_limit",
      };
    }
    // Never persist base64 / data URLs in the frozen snapshot (client must not send them).
    for (const ref of refs) {
      const caption = ref.caption ?? "";
      if (/^data:image\//i.test(caption) || caption.length > 2000) {
        return {
          ok: false,
          error: "Invalid key-image metadata in composition snapshot.",
          code: "bad_image_ref",
        };
      }
    }
  }

  const hashes = computeSnapshotHashes(snapshot);
  // Server-verified revision: if client sent a hint that disagrees with snapshot-derived revision, reject.
  if (snapshot.clientRevisionHint && snapshot.clientRevisionHint !== hashes.reportRevision) {
    // Allow if client hint is a prior hash they think they have — treat as stale browser state
    return {
      ok: false,
      error: "Browser report state is outdated relative to the composition snapshot. Refresh and try again.",
      code: "stale_browser",
    };
  }

  const worklistRef = snapshot.worklistId ?? null;
  const studyRef = snapshot.studyId ?? null;
  const reportRef = snapshot.reportId ?? null;

  // Server-verified study identity. The snapshot's ids are references to look
  // up, never evidence of whose study this is: a job must not be able to name
  // Patient A's worklist row while its clinical text came from Patient B's
  // screen, and it must not be able to name a row that does not exist. The
  // frozen snapshot itself is left byte-for-byte untouched (Model B) — only the
  // job's own identity columns carry the resolved values.
  const identity = await resolveVerifiedComposeIdentity({
    worklistId: worklistRef,
    studyId: studyRef,
    reportId: reportRef,
  });
  if (!identity.ok) {
    return { ok: false, error: identity.message, code: identity.code };
  }
  const worklistId = identity.identity.worklistId;
  const reportId = identity.identity.reportId;

  // Per-source patient identity for a combination. This sits BEFORE the insert
  // and long before any provider is contacted, so a refused merge never becomes a
  // job, never reaches a model, and cannot be argued past by anything the model
  // answers afterwards.
  const additionalReports = snapshot.additionalReports ?? [];
  if (additionalReports.length > 0) {
    const sources = await verifyComposeSourceIdentities({
      anchor: { worklistId, patientId: identity.identity.patientId },
      sources: additionalReports,
    });
    if (!sources.ok) {
      return { ok: false, error: sources.message, code: sources.code };
    }
  }

  const persisted = await loadPersistedReportToken(reportId);
  if (persisted.finalized) {
    return { ok: false, error: "Report is finalized — composition not allowed", code: "finalized" };
  }
  if (persisted.unresolved) {
    // `resolveVerifiedComposeIdentity` already proved this reportId belongs to
    // this worklist, so an unreadable row means it went away mid-request.
    return {
      ok: false,
      error: "CARE could not read the report for this study. Nothing was queued — try again.",
      code: "compose_identity_unavailable",
    };
  }
  if (args.persistedContentToken && persisted.token && args.persistedContentToken !== persisted.token) {
    return {
      ok: false,
      error: "Persisted report changed in another session. Re-open the study and compose again.",
      code: "stale_persisted",
    };
  }

  // Server-derived persistence baseline.
  //
  // `args.persistedContentToken` above and the four `source*Hash` columns below
  // are all the browser's own account of the text in its editor. None of them
  // says what the database held, which is the thing an Apply has to be checked
  // against — a second workstation's save, a reload, or a draft that was never
  // saved at all are indistinguishable from that side. So the job records the
  // token of the study's authoritative draft row as the server read it here,
  // before the AI is asked to draft, and Apply is only ever allowed against
  // that. `patient_reports` cannot carry this duty: a workspace study has no
  // such row until it is signed.
  const baseline = await captureComposeBaseline(worklistId, identity.identity.patientId);
  if (!baseline.ok) {
    return { ok: false, error: baseline.message, code: baseline.code };
  }

  // Dedupe active identical jobs
  if (worklistId) {
    const [existing] = await db
      .select()
      .from(aiReportComposeJobsTable)
      .where(
        and(
          eq(aiReportComposeJobsTable.worklistId, worklistId),
          eq(aiReportComposeJobsTable.sourceReportRevision, hashes.reportRevision),
          eq(aiReportComposeJobsTable.inputHash, hashes.inputHash),
          eq(aiReportComposeJobsTable.jobKind, jobKind),
          inArray(aiReportComposeJobsTable.status, [...TERMINAL_FOR_DEDUPE]),
        ),
      )
      .limit(1);
    if (existing) {
      // This dedupe is a double-submit guard over the SAME frozen input, so the job the caller gets
      // back is the one already queued — and the reference-knowledge setting that will run is the
      // one THAT ROW carries, not the one this second request asked for. Answering with the
      // incoming contract would have the response and the row telling different stories.
      const existingOverride = decodeRagOverrideEnvelope(existing.validationJson);
      return {
        ok: true,
        jobId: existing.id,
        deduped: true,
        status: existing.status,
        reportRevision: hashes.reportRevision,
        inputHash: hashes.inputHash,
        sources: summarizeSources(snapshot.observations),
        ...(existingOverride ? { ragOverride: existingOverride } : {}),
      };
    }
  }

  const [inserted] = await db.transaction(async (tx) => {
    // The per-job envelopes share the row's existing JSON column: the RAG override
    // and the cloud-image consent are both answers decided at the HTTP boundary
    // and consumed later by the worker, and neither may be lost to the other.
    const ragEnvelopeJson = encodeRagOverrideEnvelope(args.ragOverride);
    // A consent is only meaningful on a job that actually carries pixels; on any
    // other job it is dropped rather than recorded, so the column stays exactly
    // the shape it had before this field existed for every text-only request.
    const consentEligible =
      args.imageConsent?.attested === true
      && snapshot.aiMode === "SELECTED_IMAGES"
      && (snapshot.selectedKeyImages ?? []).length > 0;
    const consentEnvelopeJson = encodeImageConsentEnvelope(
      consentEligible ? args.imageConsent : null,
    );
    const validationJsonAtEnqueue =
      ragEnvelopeJson && consentEnvelopeJson
        ? JSON.stringify({
            ...(JSON.parse(ragEnvelopeJson) as Record<string, unknown>),
            ...(JSON.parse(consentEnvelopeJson) as Record<string, unknown>),
          })
        : (ragEnvelopeJson ?? consentEnvelopeJson);
    const [row] = await tx
      .insert(aiReportComposeJobsTable)
      .values({
        // Resolved server-side from the worklist row, not from the browser:
        // study_id holds the billed radiology_studies.id that row points at,
        // worklist_id its primary key, report_id the report of record bound to it.
        studyId: identity.identity.studyId,
        worklistId,
        reportId,
        jobKind,
        status: "QUEUED",
        sourceReportRevision: hashes.reportRevision,
        sourceFindingsHash: hashes.findingsHash,
        sourceImpressionHash: hashes.impressionHash,
        sourceRecommendationHash: hashes.recommendationHash,
        inputHash: hashes.inputHash,
        inputSnapshotJson: JSON.stringify(snapshot),
        // The per-job reference-knowledge decision and cloud-image consent, kept in
        // the JSON column this table already uses for the run's own account of itself
        // (the worker replaces it with the validation result and `provenance` when the
        // job settles — `withJobEnvelopes` carries both envelopes through that write).
        // NULL on every job that asked for neither, which is what keeps the default
        // path byte-identical. No new column, no migration.
        validationJson: validationJsonAtEnqueue,
        createdBy: args.createdBy ?? null,
        createdByStaffId: args.createdByStaffId ?? null,
        priority: priorityForKind(jobKind),
      })
      .returning();

    // The server-derived baseline, written in the same transaction as the job so
    // a job can never exist without the evidence that says what the saved report
    // held when the AI was asked to draft it. Raw SQL because these columns are
    // only ever touched transactionally (see composePersistence.ts) and because
    // the insert must not become two commits.
    await tx.execute(sql`
      UPDATE ai_report_compose_jobs
         SET source_persisted_token = ${baseline.token},
             source_draft_id = ${baseline.draftId},
             applied_persisted_token = NULL
       WHERE id = ${row.id}`);
    return [row];
  });

  const queue = await enqueueRadiologyJob({
    operationType: AI_REPORT_COMPOSE_JOB,
    entityType: "ai_report_compose_job",
    entityId: inserted.id,
    payload: { composeJobId: inserted.id, jobKind, priority: priorityForKind(jobKind) },
    // `dicom_retry_queue.idempotency_key` is unique whatever the row's status, so a compose
    // job must never share a key with a DIFFERENT compose job — the later one would land its
    // row against the earlier job's already-finished queue row and never be claimed. Two
    // collisions existed; both are now keyed apart:
    //   · two jobs differing only in their per-job reference-knowledge setting (the A/B
    //     comparison this field exists to allow), and
    //   · B6: a regenerate with completely unchanged input after the first job settled —
    //     the radiologist's deliberate re-queue, which the compose-level dedupe (active
    //     identical jobs only, ai_report_compose_jobs_idem_uq) correctly declines to
    //     swallow, so the queue key must not swallow it either.
    // The job's own id makes every compose row own exactly one queue row, so a terminal
    // queue row can never stand in front of a new run. Double-submits of an identical
    // ACTIVE job are still deduped before this point.
    idempotencyKey:
      `ai:compose:${worklistId ?? "x"}:${hashes.reportRevision}:${hashes.inputHash}:${jobKind}`
      + (args.ragOverride?.needsRecording ? `:rag-${args.ragOverride.effective}` : "")
      + `:job-${inserted.id}`,
    maxRetries: 2,
  });

  await db
    .update(aiReportComposeJobsTable)
    .set({ queueJobId: queue.id > 0 ? queue.id : null, updatedAt: new Date() })
    .where(eq(aiReportComposeJobsTable.id, inserted.id));

  if (worklistId) {
    await db
      .update(radiologyWorklistTable)
      .set({
        aiComposeStatus: "QUEUED",
        aiComposeJobId: inserted.id,
        aiComposeUpdatedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(radiologyWorklistTable.id, worklistId));
  }

  return {
    ok: true,
    jobId: inserted.id,
    deduped: false,
    status: "QUEUED",
    reportRevision: hashes.reportRevision,
    inputHash: hashes.inputHash,
    sources: summarizeSources(snapshot.observations),
    // Echoed so the workspace can say what it actually queued — an ignored request is a fact the
    // operator is owed, not something to discover in the row afterwards.
    ...(args.ragOverride?.needsRecording ? { ragOverride: args.ragOverride } : {}),
  };
}

export async function processComposeJob(composeJobId: number): Promise<{ ok: boolean; detail?: string }> {
  const [job] = await db
    .select()
    .from(aiReportComposeJobsTable)
    .where(eq(aiReportComposeJobsTable.id, composeJobId))
    .limit(1);
  if (!job) return { ok: true, detail: "compose job missing — no-op" };
  if (["APPLIED", "DISCARDED", "CANCELLED", "OBSOLETE"].includes(job.status)) {
    return { ok: true, detail: `already ${job.status}` };
  }

  // Finalized report → OBSOLETE, never mutate
  const persisted = await loadPersistedReportToken(job.reportId);
  if (persisted.finalized) {
    await db
      .update(aiReportComposeJobsTable)
      .set({ status: "OBSOLETE", completedAt: new Date(), safeError: "report_finalized", updatedAt: new Date() })
      .where(eq(aiReportComposeJobsTable.id, job.id));
    await syncWorklistStatus(job.worklistId, "OBSOLETE", job.id);
    return { ok: true, detail: "obsolete — finalized" };
  }

  // Claim the row before spending a model call on it. Two doors can ask for the
  // same job — the background tick and the workspace's `process-now` — and an
  // unclaimed second run used to execute a draft the first run had already
  // delivered, then land its result minutes later over whatever the
  // radiologist had since reviewed and applied. Only a QUEUED job may start.
  const claimed = await db
    .update(aiReportComposeJobsTable)
    .set({ status: "COMPOSING", startedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(aiReportComposeJobsTable.id, job.id),
        eq(aiReportComposeJobsTable.status, "QUEUED"),
      ),
    )
    .returning({ id: aiReportComposeJobsTable.id });
  if (claimed.length === 0) {
    return { ok: true, detail: `not claimable (${job.status})` };
  }
  await syncWorklistStatus(job.worklistId, "COMPOSING", job.id);

  let snapshot: ComposerInputSnapshot;
  try {
    snapshot = ComposerInputSnapshotSchema.parse(JSON.parse(job.inputSnapshotJson));
  } catch {
    await failJob(job.id, job.worklistId, "bad_stored_snapshot");
    return { ok: false, detail: "bad_stored_snapshot" };
  }

  // The per-job reference-knowledge decision, read back off the row the request wrote.
  //
  // The staff session that authorized it is long gone by here — this is a queue worker, and the
  // workspace's `process-now` reaches the same function on the same row from the other direction —
  // so the answer is CARRIED, never re-derived. Re-deriving it here would need a permission check
  // against whoever happened to press the button, which is how one job comes to mean two different
  // things depending on which door ran it. A row with no envelope is the default, exactly as it was
  // before this field existed.
  const ragOverride = decodeRagOverrideEnvelope(job.validationJson);

  // The per-request cloud-image consent, read back off the row the request wrote.
  // The staff session that attested is long gone by here — same queue-worker
  // reality the RAG override above lives under — so the answer is CARRIED, never
  // re-derived. `consentAttestedPerRequest` below is the one term that unlocks a
  // patient-derived cloud image send in Clinical mode; a row without an envelope
  // keeps Stage 1 PR-A's refusal, which is what a job from before this field
  // existed (or one nobody consented to) must do.
  const imageConsent = decodeImageConsentEnvelope(job.validationJson);

  // Re-verify a combination's source identities HERE, not only at enqueue.
  //
  // Two ways a job that was honest when it was queued is not honest now: the
  // clinic's queue is a background worker, so a QUEUED combination can sit for
  // minutes; and Match Center can re-link a study to a different patient in that
  // window (or the anchor can be signed by another workstation). The other
  // reason is the upgrade: a job written by a build that pre-dates this gate has
  // sources with no identity on them at all, and the only way it is refused is if
  // the thing that contacts the model checks. Refusing here means no prompt is
  // ever built from an unverified report, which is what makes "the AI cannot
  // override an identity refusal" a property of the code rather than a promise.
  let sourceIdentities: VerifiedComposeSource[] = [];
  const sourcesToVerify = snapshot.additionalReports ?? [];
  if (sourcesToVerify.length > 0) {
    const anchor = await resolveVerifiedComposeIdentity({
      worklistId: job.worklistId,
      studyId: job.studyId,
      reportId: job.reportId,
    });
    if (!anchor.ok) {
      await failJob(job.id, job.worklistId, anchor.code);
      return { ok: true, detail: anchor.code };
    }
    const verified = await verifyComposeSourceIdentities({
      anchor: { worklistId: anchor.identity.worklistId, patientId: anchor.identity.patientId },
      sources: sourcesToVerify,
    });
    if (!verified.ok) {
      await failJob(job.id, job.worklistId, verified.code, undefined, undefined, undefined, {
        sourceIdentity: { refused: verified.code, message: verified.message },
      });
      return { ok: true, detail: verified.code };
    }
    sourceIdentities = verified.sources;
  }

  // Resolve authoritative draft for SELECTED_IMAGES ownership (never draftId: null).
  const { resolveAuthoritativeComposeDraft, loadCanonicalCanalApForDraft } =
    await import("./resolveComposeDraft");
  const authDraft = await resolveAuthoritativeComposeDraft({
    worklistId: job.worklistId,
    studyId: job.studyId ?? snapshot.studyId ?? null,
  });
  const ownership = {
    draftId: authDraft?.draftId ?? null,
    studyId: job.studyId ?? snapshot.studyId ?? authDraft?.studyId ?? null,
    worklistId: job.worklistId ?? authDraft?.worklistId ?? null,
    patientId: authDraft?.patientId ?? null,
    draftStudyId: authDraft?.studyId ?? null,
    draftWorklistId: authDraft?.worklistId ?? null,
    draftPatientId: authDraft?.patientId ?? null,
  };

  // The canal AP diameters of THIS draft, read server-side from the same row the
  // ownership check above resolved. The measurement grid's numbers are what the
  // signed report's canal table prints, and until now the composer only ever saw
  // the ones a sentence happened to repeat (RIS-013 gap 3). Read-only: nothing in a
  // compose job can write this record.
  const canalAp = await loadCanonicalCanalApForDraft(authDraft?.draftId ?? null);

  // STAGE 1 PR-A2 — how strict this send is, decided once, server-side.
  //
  // Read here rather than inside the engine so the engine stays a pure decision
  // function over inputs it is given, and so one request cannot evaluate the mode
  // twice and get two different answers mid-flight.
  const securityPolicy = await resolveAiSecurityPolicy();

  const run = await runReportComposer({
    kind: job.jobKind as AiComposeJobKind,
    snapshot,
    allowDeterministicFallback: true,
    ownership,
    canalAp,
    // The clinic's existing cloud-vision opt-in, now actually reaching this path:
    // before PR-A2 the durable job never passed the flag at all, so a Composer image
    // job was refused at "not allowed" whatever the admin had configured.
    cloudVisionAllowed: securityPolicy.cloudVisionAllowed,
    requireAttestation: securityPolicy.requireAttestation,
    // The one exception a clinician asked for, on THIS job only — undefined when the row carries no
    // envelope, which leaves `ff_radiology_ai_rag` deciding exactly as it always did and adds no
    // override fields to the provenance the engine writes back.
    ...(ragOverride ? { ragOverride } : {}),
    // STAGE 1 PR-A's missing caller, now wired: the clinician confirmed THIS
    // request's images at enqueue (session-stamped on the row), so the durable
    // run may present that attestation to the egress policy. Still not a bypass
    // of anything — `cloudVisionAllowed` above and the pixel de-identification
    // proof inside the adapter both still apply, and in Development mode the
    // policy never asked for this term in the first place.
    consentAttestedPerRequest: imageConsent?.attested === true,
  });

  // STAGE 1 PR-A — file the image send.
  //
  // Until now the Composer could put a patient's key images in front of a model
  // and leave no trace of it: the interactive radiology route writes an audit row
  // with `numImages`, this durable path wrote none. A policy nobody can read back
  // is not a control, so every image-bearing run is recorded — including the
  // refusals, which are the evidence that the gate is doing anything at all.
  //
  // Text-only runs are skipped deliberately: they carry no image exposure, and
  // inserting a row per professionalize click would bury the sends an auditor
  // actually needs to find.
  const imagesLoaded = run.provenance?.imagesLoaded ?? 0;
  // `cloud_image*` catches the verification refusals, but the earliest one of all
  // is named differently: `cloud_vision_not_allowed` comes from the clinic's own
  // switch being off and is decided at the count-only policy pass
  // (composeEngine.ts:569), before any image is read, so `imagesLoaded` is 0 and
  // the prefix test missed it. The result was exactly the blind spot this block
  // exists to close — an auditor reading the table could not tell "nobody ever
  // asked to send this patient's images" from "it was asked and refused".
  const refusedCloudImageEgress =
    run.safeError?.startsWith("cloud_image") === true ||
    run.safeError === "cloud_vision_not_allowed";
  let auditFiled: boolean | undefined = undefined;
  let auditLocality: ImageSendEndpointLocality | undefined = undefined;
  if (imagesLoaded > 0 || refusedCloudImageEgress) {
    // The DICOM identity comes from the worklist row, not from the snapshot: the
    // snapshot is what the browser sent, and an audit row quoting a client's
    // claim about which patient it was is not evidence.
    let studyUid: string | null = null;
    let accession: string | null = null;
    if (job.worklistId != null) {
      const wl = await db
        .select({
          studyInstanceUID: radiologyWorklistTable.studyInstanceUID,
          accessionNumber: radiologyWorklistTable.accessionNumber,
        })
        .from(radiologyWorklistTable)
        .where(eq(radiologyWorklistTable.id, job.worklistId))
        .limit(1);
      studyUid = wl[0]?.studyInstanceUID ?? null;
      accession = wl[0]?.accessionNumber ?? null;
    }
    const auditResult = await recordImageSendAudit({
      studyInstanceUID: studyUid,
      accessionNumber: accession,
      patientId: ownership.patientId ?? null,
      draftId: ownership.draftId ?? null,
      provider: run.provenance?.provider ?? run.provider ?? "unknown",
      model: run.model ?? run.provenance?.model ?? null,
      resolvedUrl: run.provenance?.resolvedEndpoint ?? null,
      executedLocality: run.provenance?.executedLocality ?? null,
      numImages: imagesLoaded,
      imageSourceTypes: run.provenance?.imageSourceTypes ?? null,
      jobReference: `compose_job:${job.id}`,
      correlationId: job.worklistId != null ? `worklist:${job.worklistId}` : null,
      success: run.ok === true,
      safeFailureReason: run.ok ? null : (run.safeError ?? "compose_failed"),
    });
    auditFiled = auditResult.filed;
    auditLocality = resolveAuditLocality(
      run.provenance?.provider ?? run.provider ?? "unknown",
      run.provenance?.resolvedEndpoint ?? null,
      run.provenance?.executedLocality ?? null,
    );
  }

  // STAGE 1 PR-A2 — the Clinical security mode's audit enforcement.
  //
  // Only an EXTERNAL send is affected, and only when the row could not be written.
  // The bytes have already left by the time this is known, so this cannot undo the
  // egress; what it refuses to do is hand the radiologist a draft whose exposure
  // nobody can account for afterwards. Local inference is never blocked by an audit
  // failure in either mode — nothing left the building, so there is nothing to prove.
  // Development mode reads `strictAudit: false` and behaves exactly as PR-A did.
  if (
    securityPolicy.strictAudit &&
    imagesLoaded > 0 &&
    auditLocality === "cloud" &&
    auditFiled === false
  ) {
    await failJob(
      job.id,
      job.worklistId,
      "cloud_image_audit_unfiled",
      run.model,
      run.fallbackUsed,
      run.latencyMs,
      run.provenance ? { provenance: run.provenance } : undefined,
    );
    // Terminal for the same reason a policy refusal is: retrying re-reads a
    // patient's frames against a database that still cannot record them.
    return { ok: true, detail: "cloud_image_audit_unfiled" };
  }

  if (!run.ok || !run.draft) {
    await failJob(
      job.id,
      job.worklistId,
      run.safeError ?? "compose_failed",
      run.model,
      run.fallbackUsed,
      run.latencyMs,
      run.provenance ? { provenance: run.provenance } : undefined,
    );
    // Do not retry endlessly on config / vision / image resolution errors
    if (
      run.safeError === "composer_model_not_configured" ||
      run.safeError === "composer_provider_not_configured" ||
      // A provider name CARE has no adapter for, and a provider the admin has
      // switched off, are both settings problems. Retrying re-reads the same
      // settings and produces the same refusal twice, with a longer wait.
      run.safeError === "composer_provider_not_supported" ||
      run.safeError?.endsWith("_provider_disabled") ||
      run.safeError === "malformed_json" ||
      // A server that answers with chain-of-thought only will answer that way
      // every time; retrying just burns the clinic GPU overnight and delays the
      // drafts that could have been written.
      run.safeError === "empty_final_content" ||
      run.safeError === "vision_model_required" ||
      run.safeError === "vision_capability_unverified" ||
      run.safeError === "composer_num_ctx_insufficient" ||
      run.safeError === "composer_context_budget_exceeded" ||
      // The same request given the same output ceiling truncates the same way.
      // Retrying repeats the mistake and hides which fix is needed: a shorter
      // request, or a provider with a larger limit.
      run.safeError === "composer_output_truncated" ||
      run.safeError?.startsWith("selected_images_") ||
      // PR-A: a cloud image refusal is a policy answer, not a transient one. The
      // same frames given the same (missing) attestation will be refused again,
      // and each retry re-reads a patient's pixels and files another refusal row.
      run.safeError?.startsWith("cloud_image_") ||
      // The same reasoning applies to the switch itself: a retry reads the same
      // `deepseekCloudVisionAllowed` row and gets the same "not allowed" back,
      // while queue churn hides which setting the clinic has to change.
      run.safeError === "cloud_vision_not_allowed"
    ) {
      return { ok: true, detail: run.safeError };
    }
    return { ok: false, detail: run.safeError };
  }

  // `job.jobKind` is what switches the conservation contract on: a
  // professionalize/refine/combine answer must contain everything the
  // radiologist wrote, and a dropped measurement or level is now a failure
  // rather than a warning the report of record never sees.
  const validation = validateComposerOutput(snapshot, run.draft, {
    kind: job.jobKind,
    canalAp,
  });
  if (!validation.ok) {
    await failJob(
      job.id,
      job.worklistId,
      validation.errors.join(",") || "validation_failed",
      run.model,
      run.fallbackUsed,
      run.latencyMs,
      {
        ...validation,
        provenance: run.provenance ?? null,
        ...(sourceIdentities.length ? { sourceIdentities } : {}),
      },
    );
    return { ok: true, detail: "validation_failed" };
  }

  const tracked = buildTrackedChanges({
    jobId: job.id,
    model: run.model,
    originalFindings: snapshot.findings,
    originalImpression: snapshot.impression,
    originalRecommendation: snapshot.recommendation,
    draft: run.draft,
  });

  // STALE check: compare frozen snapshot revision to any newer READY job supersession only.
  // Worker uses frozen snapshot — does not read live editor. STALE is decided at read/apply time
  // when client presents current hashes; here we mark READY.
  // The model answered, but the study may have moved on while it thought. This
  // write is conditional on still holding the claim because an unconditional one
  // measured on 2026-10-27 (rig `care_word_rig`, job 1) landed 10 s AFTER the
  // radiologist applied the first run's draft — `applied_at` 08:44:03.251, this
  // row's `completed_at` 08:44:13.676 — and rewrote the job as READY with fresh
  // PENDING changes. The unreviewed-AI finalize guard then counted that
  // resurrected change, so the reviewed report could never be signed, and the
  // panel (which shows the newest job) had nothing left for him to reject.
  // A late answer is dropped, never allowed to un-make a review.
  const settled = await db
    .update(aiReportComposeJobsTable)
    .set({
      status: "READY",
      outputPlanJson: JSON.stringify(run.draft),
      trackedChangesJson: JSON.stringify(tracked),
      proposedFindings: run.draft.findings,
      proposedImpression: run.draft.impression,
      proposedRecommendation: run.draft.recommendation,
      validationJson: withJobEnvelopes(job.validationJson, {
        ...validation,
        provenance: run.provenance ?? null,
        // What actually answered, and what it cost. `ai_report_compose_jobs` has
        // no provider/usage/token columns and this PR deliberately adds none, so
        // this JSON is the record — which is also why `publicJobView` now lifts it
        // out instead of leaving it unreachable.
        provider: run.provenance?.provider ?? run.model ?? null,
        usage: run.usage ?? null,
        // The individual source study identifiers of a combination, as CARE
        // resolved them (never as the browser declared them). Kept in this JSON
        // for the same reason as provider/usage: the table has no column for it,
        // `publicJobView` already returns this object, and a merged report that
        // cannot say which study each half came from is not reviewable.
        ...(sourceIdentities.length ? { sourceIdentities } : {}),
      }),
      model: run.model ?? null,
      fallbackUsed: run.fallbackUsed ?? false,
      latencyMs: run.latencyMs ?? null,
      completedAt: new Date(),
      safeError: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(aiReportComposeJobsTable.id, job.id),
        eq(aiReportComposeJobsTable.status, "COMPOSING"),
      ),
    )
    .returning({ id: aiReportComposeJobsTable.id });
  if (settled.length === 0) {
    return { ok: true, detail: `superseded — answer for job ${job.id} dropped` };
  }
  await syncWorklistStatus(job.worklistId, "READY", job.id);

  return { ok: true, detail: `ready changes=${tracked.length}` };
}

async function failJob(
  id: number,
  worklistId: number | null,
  safeError: string,
  model?: string,
  fallbackUsed?: boolean,
  latencyMs?: number,
  validation?: unknown,
): Promise<boolean> {
  // A failure is written onto the same row the request prepared, so the reference-knowledge
  // decision has to be read back before it is overwritten: "this job was asked to run with RAG
  // off, and it failed" is the audit question, and a retry or a re-process of the same row would
  // otherwise run under a mode the row no longer says anything about.
  const [current] = await db
    .select({ validationJson: aiReportComposeJobsTable.validationJson })
    .from(aiReportComposeJobsTable)
    .where(eq(aiReportComposeJobsTable.id, id))
    .limit(1);
  const failed = await db
    .update(aiReportComposeJobsTable)
    .set({
      status: "FAILED",
      safeError,
      model: model ?? null,
      fallbackUsed: fallbackUsed ?? false,
      latencyMs: latencyMs ?? null,
      validationJson: withJobEnvelopes(current?.validationJson, validation),
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(aiReportComposeJobsTable.id, id),
        inArray(aiReportComposeJobsTable.status, ["QUEUED", "COMPOSING"]),
      ),
    )
    .returning({ id: aiReportComposeJobsTable.id });
  // Same rule as the READY write: a job the radiologist already applied or
  // discarded is not re-opened by a late answer, and its worklist badge is not
  // rewritten behind their decision. The boolean tells the reaper (the only
  // caller that did not already know the row's state) whether this write landed.
  if (failed.length === 0) return false;
  await syncWorklistStatus(worklistId, "FAILED", id);
  return true;
}

/**
 * B5 — the lease a COMPOSING row holds before the consumer tick declares its
 * worker gone.
 *
 * Chosen against the two clocks that already exist: the queue requeues a RUNNING
 * row whose lock stamp has gone quiet for 10 minutes — a live handler refreshes
 * that stamp, so the window means silence, not runtime
 * (radiologyJobs.requeueStaleRunningJobs) — and a
 * single compose run is bounded well below that by the engine's own model-call
 * timeouts (30–60 s per attempt, `runtime.timeoutMs`) plus bounded retries. A
 * COMPOSING row with no settle write for 15 minutes is therefore a worker that
 * died between claim and settle — no live run can still be inside one, and no
 * queue retry can arrive inside the gap and steal a live worker's job.
 */
export const COMPOSING_LEASE_MS = 15 * 60_000;

/**
 * Reap compose jobs whose worker vanished between the QUEUED→COMPOSING claim and
 * the settle write.
 *
 * The claim CAS only accepts QUEUED, which is what makes a double model run
 * impossible — and what strands a crashed worker's row: no door will ever claim
 * a COMPOSING row again, so without this the worklist badge promises a draft
 * forever and the radiologist's only way out is a hand-edited database row. The
 * reaper gives those rows the same honest FAILED outcome any other dead run
 * gets (`failJob` keeps its applied/discarded CAS, so a row that settled in the
 * microseconds between the select and the write is untouched), and the
 * radiologist regenerates — which works because the B6 fix gives the regenerate
 * its own queue row.
 *
 * Bounded per call: one tick reaps at most `limit` rows, so a large backlog
 * drains over successive ticks instead of holding the consumer's 20 s loop.
 */
export async function reapStaleComposingJobs(
  leaseMs: number = COMPOSING_LEASE_MS,
  limit = 50,
): Promise<number> {
  const cutoff = new Date(Date.now() - leaseMs);
  const stale = await db
    .select({
      id: aiReportComposeJobsTable.id,
      worklistId: aiReportComposeJobsTable.worklistId,
    })
    .from(aiReportComposeJobsTable)
    .where(
      and(
        eq(aiReportComposeJobsTable.status, "COMPOSING"),
        // The claim write always stamps startedAt; a COMPOSING row without one
        // predates that invariant and is exactly as stranded.
        or(
          isNull(aiReportComposeJobsTable.startedAt),
          lt(aiReportComposeJobsTable.startedAt, cutoff),
        ),
      ),
    )
    .limit(limit);
  let reaped = 0;
  for (const job of stale) {
    if (await failJob(job.id, job.worklistId, "worker_lost_lease")) reaped += 1;
  }
  return reaped;
}

async function syncWorklistStatus(
  worklistId: number | null,
  status: string,
  jobId: number,
): Promise<void> {
  if (!worklistId) return;
  await db
    .update(radiologyWorklistTable)
    .set({
      aiComposeStatus: status,
      aiComposeJobId: jobId,
      aiComposeUpdatedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(radiologyWorklistTable.id, worklistId));
}

export async function getComposeJob(id: number) {
  const [job] = await db.select().from(aiReportComposeJobsTable).where(eq(aiReportComposeJobsTable.id, id)).limit(1);
  return job ?? null;
}

/**
 * The job the workspace should be showing for this study.
 *
 * Newest-by-id is not the answer the finalize guard agrees with: the guard
 * counts an unreviewed proposal on ANY live job for the study, so when a later
 * job was discarded the panel switched to "AI Discarded" and showed nothing,
 * while signing stayed blocked by the earlier draft's unreviewed sentence. The
 * radiologist was told to go and reject it in a panel that had no way to.
 * So: surface the newest job that still has a proposal awaiting review, and
 * only fall back to the newest job when nothing is waiting.
 */
export async function getLatestComposeJob(worklistId: number) {
  const rows = await db
    .select()
    .from(aiReportComposeJobsTable)
    .where(eq(aiReportComposeJobsTable.worklistId, worklistId))
    .orderBy(desc(aiReportComposeJobsTable.id))
    .limit(20);
  for (const job of rows) {
    if (!["READY", "STALE_READY"].includes(job.status)) continue;
    let changes: TrackedChange[] = [];
    try {
      const parsed: unknown = JSON.parse(job.trackedChangesJson ?? "[]");
      changes = Array.isArray(parsed) ? (parsed as TrackedChange[]) : [];
    } catch {
      changes = [];
    }
    if (changes.some((c) => c?.reviewState === "PENDING")) return job;
  }
  return rows[0] ?? null;
}

/**
 * Evaluate STALE against client-provided current hashes (live editor + live
 * canonical study context). Never mutates report.
 *
 * Two invalidation axes (PR #656 final safety hardening):
 *
 *  1. `reportRevision` (clinically EDITABLE report state — findings text,
 *     impression text, recommendation text, canonical observations).
 *     Captures radiologist edits to the report content while the AI was
 *     composing. Was already validated by PR #654.
 *
 *  2. `inputHash` (full frozen AI input — including canonical STUDY CONTEXT
 *     such as modality, region, regions, bodyPart, family, spineSegment,
 *     protocol, reportTitle). Captures study-identity changes such as
 *     Plain → Contrast, or LS Spine + Whole Spine Screening → LS Spine only,
 *     even when the narrative text and observations did NOT change.
 *     Without this axis a READY draft generated for "MRI Brain Plain" would
 *     remain blindly applicable after the radiologist switched the protocol
 *     to "MRI Brain Contrast" — that is unsafe and exactly the blocker
 *     PR #656 fixes.
 *
 * Backward compatibility:
 *  - If `current.inputHash` is absent (legacy client), only axis 1 is
 *    enforced. New clients always provide `inputHash`.
 *
 * Model B preserved:
 *  - The worker still uses the frozen enqueue-time snapshot to compose.
 *  - This function ONLY performs apply/review freshness safety.
 *  - No live reread of workspace context happens by the worker.
 *
 * The pure stale-decision is delegated to `isComposeJobStale` in
 * `snapshot.ts` so it can be unit-tested without a live database.
 */
export async function evaluateJobFreshness(
  jobId: number,
  current: {
    findingsHash: string;
    impressionHash: string;
    recommendationHash: string;
    reportRevision: string;
    /** Optional live `inputHash` recomputed by the client from the SAME
     * canonical snapshot fields the client used at enqueue time. When
     * present, a mismatch against the job's stored `inputHash` flips
     * READY → STALE_READY so study-context changes cannot be silently
     * applied as if current. Backward compatible — legacy clients omit. */
    inputHash?: string;
  },
): Promise<{ status: AiComposeJobStatus; stale: boolean }> {
  const job = await getComposeJob(jobId);
  if (!job) return { status: "FAILED", stale: false };
  if (!["READY", "STALE_READY"].includes(job.status)) {
    return { status: job.status as AiComposeJobStatus, stale: false };
  }
  const { stale } = isComposeJobStale({
    jobStatus: job.status,
    storedReportRevision: job.sourceReportRevision,
    storedFindingsHash: job.sourceFindingsHash,
    storedImpressionHash: job.sourceImpressionHash,
    storedInputHash: job.inputHash,
    current,
  });
  if (stale && job.status === "READY") {
    await db
      .update(aiReportComposeJobsTable)
      .set({ status: "STALE_READY", updatedAt: new Date() })
      .where(eq(aiReportComposeJobsTable.id, jobId));
    await syncWorklistStatus(job.worklistId, "STALE_READY", jobId);
    return { status: "STALE_READY", stale: true };
  }
  return { status: job.status as AiComposeJobStatus, stale };
}

export async function updateTrackedChangeState(
  jobId: number,
  changeId: string,
  reviewState: TrackedChange["reviewState"],
): Promise<{ ok: boolean; changes?: TrackedChange[]; error?: string }> {
  const job = await getComposeJob(jobId);
  if (!job) return { ok: false, error: "not_found" };
  if (!["READY", "STALE_READY"].includes(job.status)) return { ok: false, error: "not_ready" };
  let changes: TrackedChange[] = [];
  try {
    changes = JSON.parse(job.trackedChangesJson ?? "[]") as TrackedChange[];
  } catch {
    return { ok: false, error: "bad_changes" };
  }
  const now = new Date().toISOString();
  const next = changes.map((c) => {
    if (c.id !== changeId) return c;
    return {
      ...c,
      reviewState,
      acceptedAt: reviewState === "ACCEPTED" || reviewState === "EDITED" ? now : c.acceptedAt,
      rejectedAt: reviewState === "REJECTED" ? now : c.rejectedAt,
    };
  });
  await db
    .update(aiReportComposeJobsTable)
    .set({ trackedChangesJson: JSON.stringify(next), updatedAt: new Date() })
    .where(eq(aiReportComposeJobsTable.id, jobId));
  // Job remains READY — change review state is separate (Guard 2)
  return { ok: true, changes: next };
}

/**
 * P1-2 — edit-before-apply, server leg. The radiologist's edit of a proposed
 * change is persisted into `tracked_changes_json` (`proposedText` +
 * `reviewState: "EDITED"`) beside accept/reject, so a page reload, the
 * Apply-time job refresh, or a second reviewer can no longer resurrect the
 * un-edited AI text the FE-only U20 fix was vulnerable to.
 *
 * Editing a change implies intent to apply it: the change moves to the
 * accepted family (`acceptedAt` stamped), exactly like `updateTrackedChangeState`
 * treats EDITED. Empty text is refused — an empty proposal is a reject, not an edit.
 */
export async function editTrackedChangeText(
  jobId: number,
  changeId: string,
  text: string,
): Promise<{ ok: boolean; changes?: TrackedChange[]; error?: string }> {
  const job = await getComposeJob(jobId);
  if (!job) return { ok: false, error: "not_found" };
  if (!["READY", "STALE_READY"].includes(job.status)) return { ok: false, error: "not_ready" };
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "empty_text" };
  let changes: TrackedChange[] = [];
  try {
    changes = JSON.parse(job.trackedChangesJson ?? "[]") as TrackedChange[];
  } catch {
    return { ok: false, error: "bad_changes" };
  }
  if (!changes.some((c) => c.id === changeId)) return { ok: false, error: "change_not_found" };
  const now = new Date().toISOString();
  const next = changes.map((c) =>
    c.id === changeId
      ? { ...c, proposedText: trimmed, reviewState: "EDITED" as const, acceptedAt: now }
      : c,
  );
  await db
    .update(aiReportComposeJobsTable)
    .set({ trackedChangesJson: JSON.stringify(next), updatedAt: new Date() })
    .where(eq(aiReportComposeJobsTable.id, jobId));
  // Job remains READY — change review state is separate (Guard 2)
  return { ok: true, changes: next };
}

export async function markComposeApplied(opts: {
  jobId: number;
  appliedBy?: string;
  appliedByStaffId?: number | null;
  /** Client must confirm which change ids were accepted into canonical report. */
  acceptedChangeIds: string[];
  /**
   * Which study the clinician is applying into. Required — and resolved
   * against `radiology_worklist` / `patient_reports` on the server, never
   * trusted as given. An Apply that does not name a target is refused:
   * unverifiable identity is not permitted identity.
   */
  target?: ComposeStudyRefs | null;
  /** `req.staffSession.subjectId` — checked against an active study write lock,
   * on the same terms as POST /save-draft. */
  staffId?: number | null;
  /**
   * Live hashes at Apply time (required for new clients). When provided,
   * READY jobs that no longer match the live editor/ledger/study context
   * are flipped to STALE_READY and Apply is rejected — closes the
   * READY→edit→Apply race where poll already stopped.
   */
  findingsHash?: string;
  impressionHash?: string;
  recommendationHash?: string;
  reportRevision?: string;
  inputHash?: string;
}): Promise<{ ok: boolean; error?: string; code?: string; message?: string }> {
  const job = await getComposeJob(opts.jobId);
  // `error` stays the machine token every existing caller and test matches on;
  // `message` is the clinician-facing sentence, so the wording lives in one
  // place instead of being re-invented by each client that renders a refusal.
  if (!job) {
    return {
      ok: false,
      error: "not_found",
      message: "This AI draft no longer exists. Nothing was changed.",
    };
  }
  if (!["READY", "STALE_READY"].includes(job.status)) {
    return {
      ok: false,
      error: "not_ready",
      message: `This AI draft is ${String(job.status).toLowerCase()}, so it cannot be applied. Nothing was changed.`,
    };
  }
  if (job.status === "STALE_READY") {
    return {
      ok: false,
      error: "stale_ready",
      message: "The report has changed since this AI draft was generated. Please review and regenerate.",
    };
  }

  // Verified study identity, BEFORE anything is recorded as applied. The job's
  // stored binding and the caller's target are each re-read from server rows
  // and must describe the same study, the same patient and the same report —
  // comparing two client integers would prove nothing, because both sides can
  // be forged.
  const identity = await verifyComposeJobIdentity({
    job,
    target: opts.target ?? {},
    staffId: opts.staffId ?? null,
  });
  if (!identity.ok) {
    return { ok: false, error: identity.code, code: identity.code, message: identity.message };
  }

  if (opts.reportRevision) {
    const freshness = await evaluateJobFreshness(opts.jobId, {
      findingsHash: opts.findingsHash ?? "",
      impressionHash: opts.impressionHash ?? "",
      recommendationHash: opts.recommendationHash ?? "",
      reportRevision: opts.reportRevision,
      ...(opts.inputHash ? { inputHash: opts.inputHash } : {}),
    });
    if (freshness.stale || freshness.status === "STALE_READY") {
      return { ok: false, error: "stale_ready" };
    }
  }

  const persisted = await loadPersistedReportToken(job.reportId);
  if (persisted.finalized) {
    return {
      ok: false,
      error: "finalized",
      message: "The target report is finalized. AI changes cannot be applied.",
    };
  }
  if (persisted.unresolved) {
    return {
      ok: false,
      error: "compose_identity_unavailable",
      code: "compose_identity_unavailable",
      message:
        "CARE could not read the report this draft was generated against, so it cannot confirm the apply is safe. Nothing was changed.",
    };
  }

  let changes: TrackedChange[] = [];
  try {
    changes = JSON.parse(job.trackedChangesJson ?? "[]") as TrackedChange[];
  } catch {
    return { ok: false, error: "bad_changes" };
  }
  const now = new Date().toISOString();
  const accepted = new Set(opts.acceptedChangeIds);
  // A change he already said no to stays no. `acceptedChangeIds` is a client list, and
  // the stored review state is what the radiologist actually did; letting a later Apply
  // name a rejected id and come back ACCEPTED would put text into his report that he
  // discarded, under an audit row that says he accepted it. Refusing is also the honest
  // answer to the mismatch itself — a client that sends a rejected id has a review state
  // that is not this job's, which is exactly the stale panel Apply refuses above.
  const resurrected = changes.filter((c) => c.reviewState === "REJECTED" && accepted.has(c.id));
  if (resurrected.length > 0) {
    const fields = [...new Set(resurrected.map((c) => c.field.toLowerCase()))].join(" and ");
    return {
      ok: false,
      error: "change_already_rejected",
      code: "change_already_rejected",
      message:
        `${resurrected.length} change${resurrected.length === 1 ? "" : "s"} in this draft — in the ${fields} — `
        + "were rejected when you reviewed it, so they cannot be applied. Nothing was changed.",
    };
  }
  const next = changes.map((c) =>
    accepted.has(c.id)
      ? { ...c, reviewState: "ACCEPTED" as const, acceptedAt: now }
      : c.reviewState === "PENDING"
        ? { ...c, reviewState: "REJECTED" as const, rejectedAt: now }
        : c,
  );

  // An OBSERVATIONS job proposes rows for the canonical finding ledger, not
  // report text — it produces no tracked changes. Letting it reach Apply would
  // "prove" that zero accepted sentences are present in the report, which is a
  // vacuous pass stamping APPLIED on a job that applied nothing. Inserting a
  // proposed observation is the workspace's own mutation path, with its own
  // audit, and that is where the decision belongs.
  if (job.jobKind === "OBSERVATIONS") {
    return {
      ok: false,
      error: "compose_nothing_to_apply",
      code: "compose_nothing_to_apply",
      message:
        "This AI job proposes structured findings rather than report text, so there is nothing to apply. "
        + "Insert the observations you want from the proposal; your report was not changed.",
    };
  }

  // Durability before attribution.
  //
  // The accepted text has to be in the study's saved report before this job may
  // say it was applied. That is the whole of PROMPT 4's final objective, and the
  // order matters: the proof is read and the status is flipped in ONE
  // transaction, with the draft row locked, so an APPLIED row is never a promise
  // about a write that has not happened. Before this, the sequence was
  // "client mutates its editor → server marks APPLIED → autosave may or may not
  // persist later", which let a crash, a closed tab or a failing autosave leave
  // a job recorded as applied while its accepted sentences were in no database.
  //
  // The refusal never touches the clinician's text: nothing here writes clinical
  // content, and the workspace's own save path is untouched apart from the
  // composer-tagged compare-and-set in `authoriseComposeSaveTx`.
  const acceptedChanges = next
    .filter((c) => accepted.has(c.id))
    .map((c) => ({
      field: (c.field === "IMPRESSION"
        ? "impression"
        : c.field === "RECOMMENDATION"
          ? "recommendation"
          : "findings") as ComposeAcceptedField,
      text: c.proposedText ?? "",
      originalText: c.originalText ?? "",
    }));

  const outcome = await db.transaction(async (tx) => {
    const durability = await verifyComposeDurabilityTx(tx, {
      jobId: opts.jobId,
      worklistId: identity.identity.worklistId,
      patientId: identity.identity.patientId,
      accepted: acceptedChanges,
    });
    if (!durability.ok) return { kind: "refused" as const, code: durability.code, message: durability.message };

    // Compare-and-set on the status the caller actually reviewed. Two Apply
    // requests for one READY job (double-click, retry after a timeout, a second
    // workstation on the same study) used to both pass every check above and
    // both write APPLIED, so the second one re-recorded an apply that had already
    // happened. The status column is the only durable evidence of the transition,
    // so the transition itself has to be the guard.
    const flipped = await tx
      .update(aiReportComposeJobsTable)
      .set({
        status: "APPLIED",
        trackedChangesJson: JSON.stringify(next),
        appliedAt: new Date(),
        appliedBy: opts.appliedBy ?? null,
        appliedByStaffId: opts.appliedByStaffId ?? null,
        updatedAt: new Date(),
      })
      .where(and(eq(aiReportComposeJobsTable.id, opts.jobId), eq(aiReportComposeJobsTable.status, "READY")))
      .returning({ id: aiReportComposeJobsTable.id });
    if (flipped.length === 0) return { kind: "already" as const };
    return { kind: "applied" as const };
  });

  if (outcome.kind === "refused") {
    return { ok: false, error: outcome.code, code: outcome.code, message: outcome.message };
  }
  if (outcome.kind === "already") {
    return {
      ok: false,
      error: "already_applied",
      code: "already_applied",
      message:
        "This AI draft has already been applied or superseded, so it was not applied again. Nothing was changed.",
    };
  }
  await syncWorklistStatus(job.worklistId, "APPLIED", opts.jobId);
  return { ok: true };
}

export async function discardComposeJob(opts: {
  jobId: number;
  by?: string;
}): Promise<{ ok: boolean; error?: string }> {
  const job = await getComposeJob(opts.jobId);
  if (!job) return { ok: false, error: "not_found" };
  if (ACTIVE.includes(job.status as (typeof ACTIVE)[number])) {
    await db
      .update(aiReportComposeJobsTable)
      .set({ status: "CANCELLED", discardedAt: new Date(), updatedAt: new Date(), safeError: "cancelled_by_user" })
      .where(eq(aiReportComposeJobsTable.id, opts.jobId));
    await syncWorklistStatus(job.worklistId, "CANCELLED", opts.jobId);
    return { ok: true };
  }
  await db
    .update(aiReportComposeJobsTable)
    .set({ status: "DISCARDED", discardedAt: new Date(), updatedAt: new Date() })
    .where(eq(aiReportComposeJobsTable.id, opts.jobId));
  await syncWorklistStatus(job.worklistId, "DISCARDED", opts.jobId);
  void opts.by;
  return { ok: true };
}

/** PHI retention: prune input snapshots for terminal jobs older than retention days. */
export async function pruneComposeSnapshots(): Promise<number> {
  const { retentionDays } = await getComposerSettings();
  const cutoff = new Date(Date.now() - retentionDays * 86400_000);
  const result = await db
    .update(aiReportComposeJobsTable)
    .set({
      inputSnapshotJson: "{\"pruned\":true}",
      snapshotPrunedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        inArray(aiReportComposeJobsTable.status, ["APPLIED", "DISCARDED", "FAILED", "CANCELLED", "OBSOLETE"]),
        lt(aiReportComposeJobsTable.completedAt, cutoff),
        sql`${aiReportComposeJobsTable.snapshotPrunedAt} IS NULL`,
      ),
    )
    .returning({ id: aiReportComposeJobsTable.id });
  return result.length;
}

export function publicJobView(job: typeof aiReportComposeJobsTable.$inferSelect) {
  let trackedChanges: TrackedChange[] = [];
  let validation: unknown = null;
  let draft: unknown = null;
  try {
    trackedChanges = JSON.parse(job.trackedChangesJson ?? "[]");
  } catch { /* ignore */ }
  try {
    validation = job.validationJson ? JSON.parse(job.validationJson) : null;
  } catch { /* ignore */ }
  try {
    draft = job.outputPlanJson ? JSON.parse(job.outputPlanJson) : null;
  } catch { /* ignore */ }

  let sources: Record<string, number> = {};
  let requestScope: ComposerRequestScope | null = null;
  try {
    const snap = JSON.parse(job.inputSnapshotJson) as ComposerInputSnapshot;
    sources = summarizeSources(snap.observations ?? []);
    // The four fields the tab cannot recompute for itself once it has moved on
    // (see `requestScopeOf` in snapshot.ts). Without them the browser hashes a
    // snapshot that is not the one the model was shown, and a Refine draft is
    // STALE on arrival forever. Not a new disclosure: each value is text this
    // same tab sent, for this same study — the rest of the snapshot (clinical
    // history, technique, the observation ledger) stays server-side.
    requestScope = requestScopeOf(snap);
  } catch { /* pruned */ }

  return {
    id: job.id,
    studyId: job.studyId,
    worklistId: job.worklistId,
    reportId: job.reportId,
    jobKind: job.jobKind,
    status: job.status,
    sourceReportRevision: job.sourceReportRevision,
    sourceFindingsHash: job.sourceFindingsHash,
    sourceImpressionHash: job.sourceImpressionHash,
    sourceRecommendationHash: job.sourceRecommendationHash,
    inputHash: job.inputHash,
    /** Frozen request-scoped fields — see `requestScopeOf`. Null only when the
     * snapshot is gone, and a job with no snapshot is never READY. */
    requestScope,
    proposedFindings: job.proposedFindings,
    proposedImpression: job.proposedImpression,
    proposedRecommendation: job.proposedRecommendation,
    trackedChanges,
    draft,
    validation,
    sources,
    model: job.model,
    // Derived from the JSON this service writes at READY, not from new columns:
    // "which provider answered, and what did it cost" used to require reading
    // `validation_json` by hand, and no screen did.
    provider:
      (validation as { provenance?: { provider?: string | null } } | null)?.provenance
        ?.provider ?? null,
    usage: (validation as { usage?: unknown } | null)?.usage ?? null,
    fallbackUsed: job.fallbackUsed,
    latencyMs: job.latencyMs,
    safeError: job.safeError,
    createdBy: job.createdBy,
    appliedBy: job.appliedBy,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    appliedAt: job.appliedAt,
    discardedAt: job.discardedAt,
    // Never return full input snapshot in list/GET by default — PHI
    hasSnapshot: !job.snapshotPrunedAt && job.inputSnapshotJson !== "{\"pruned\":true}",
  };
}

export async function composeDiagnostics() {
  const settings = await getComposerSettings();
  const counts = await db.execute(sql`
    SELECT status, count(*)::int AS c
    FROM ai_report_compose_jobs
    WHERE created_at > now() - interval '7 days'
    GROUP BY status
  `);
  const rows = executeComposeRows<{ status: string; c: number }>(counts);
  const byStatus: Record<string, number> = {};
  for (const r of rows) byStatus[r.status] = r.c;

  const [lastOk] = await db
    .select({ id: aiReportComposeJobsTable.id, completedAt: aiReportComposeJobsTable.completedAt, model: aiReportComposeJobsTable.model })
    .from(aiReportComposeJobsTable)
    .where(inArray(aiReportComposeJobsTable.status, ["READY", "APPLIED"]))
    .orderBy(desc(aiReportComposeJobsTable.completedAt))
    .limit(1);
  const [lastFail] = await db
    .select({ id: aiReportComposeJobsTable.id, completedAt: aiReportComposeJobsTable.completedAt, safeError: aiReportComposeJobsTable.safeError })
    .from(aiReportComposeJobsTable)
    .where(eq(aiReportComposeJobsTable.status, "FAILED"))
    .orderBy(desc(aiReportComposeJobsTable.completedAt))
    .limit(1);

  return {
    backgroundEnabled: settings.backgroundEnabled,
    concurrency: settings.concurrency,
    retentionDays: settings.retentionDays,
    queueDepth: (byStatus.QUEUED ?? 0) + (byStatus.COMPOSING ?? 0),
    byStatus,
    lastSuccess: lastOk ?? null,
    lastFailure: lastFail ?? null,
  };
}
