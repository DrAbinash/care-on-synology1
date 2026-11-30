/**
 * AI Shadow Pipeline — the one AI execution pipeline (P1 G4/G5/G6; P2 G7/G9).
 *
 * Runs as a handler on the EXISTING radiology job engine (radiologyJobs.ts) —
 * no new scheduler/worker/queue. SHADOW-ONLY: stores snapshot + manifest +
 * evidence + structured draft; never touches reports or the reporting UI.
 *
 * P2 fills the inference seam with the AI Gateway and adds the trust layer:
 *   snapshot → structured image selection → immutable manifest →
 *   AI Gateway inference (routing/resilience/contract) →
 *   deterministic Quality Engine (rules before AI) →
 *   trust gauntlet (grounding/laterality/negation/contradiction; det. overrides) →
 *   persist (valid + quarantined, shadow). Degrades to deterministic-only on failure.
 */
import { db } from "@workspace/db";
import {
  studySnapshotsTable, aiProcessingManifestsTable, aiShadowDraftsTable, aiEvidenceTable, canonicalStudyTable,
  radiologyWorklistTable,
} from "@workspace/db/schema";
import { and, desc, eq } from "drizzle-orm";
import { getNextProvisionalVersion } from "./provisionalVersioning";
import type { RadiologyJobHandler } from "../radiologyJobs";
import { enqueueRadiologyJob } from "../radiologyJobs";
import { buildSnapshotManifest, decideRevision, type InstanceRef } from "./studySnapshot";
import { computeInputHash } from "./processingManifest";
import { selectImageAnchors, type ImageAnchor, type SelectedImage } from "./studyImageSelection";
import { listStudyInstances, renderAnchors } from "./studyImageFetch";
import { shadowStubProvider, type ShadowInferenceProvider } from "./shadowInference";
import { runDeterministicQuality } from "./rulesBeforeAi";
import { applyTrustGauntlet, type GauntletFinding } from "./findingValidation";
import { classifyShadowDraftUsability, buildWorklistAiDraftPointer, hasUsableClinicalDraft } from "./shadowDraftUsability";
import { logger } from "../logger";

export const AI_SHADOW_PIPELINE_JOB = "ai_shadow_pipeline";

// Stable pipeline versions. The MODEL that answers is recorded per-run from the
// gateway's provenance; the inputHash uses a stable model-POLICY version so
// dedup is invariant across provider fallback (audit: modelVersion is not part
// of the idempotency key).
const P2_META = {
  modelPolicyVersion: "ai-gateway-p2", // for inputHash only (stable)
  promptVersion: "radiology-draft-p2-v1",
  knowledgePackVersion: "unversioned-p2",
  rulesVersion: "report-quality",
  measurementEngineVersion: "lib-measurements-p2",
};

export interface ShadowJobPayload {
  studyInstanceUid: string;
  radiologyStudyId?: number | null;
  modality?: string | null;
}

export interface ShadowPipelineDeps {
  listInstances: (uid: string) => Promise<InstanceRef[]>;
  renderAnchors: (uid: string, anchors: ImageAnchor[]) => Promise<SelectedImage[]>;
  provider: ShadowInferenceProvider;
}
const defaultDeps: ShadowPipelineDeps = {
  listInstances: listStudyInstances,
  renderAnchors,
  provider: shadowStubProvider, // default is the stub; the registered handler injects the gateway
};

export async function enqueueAiShadowJob(
  p: ShadowJobPayload & { arrivalSignature?: string },
): Promise<{ id: number; created: boolean }> {
  const sig = p.arrivalSignature ?? "auto";
  return enqueueRadiologyJob({
    operationType: AI_SHADOW_PIPELINE_JOB,
    entityType: "study",
    entityId: p.radiologyStudyId ?? null,
    payload: {
      studyInstanceUid: p.studyInstanceUid,
      radiologyStudyId: p.radiologyStudyId ?? null,
      modality: p.modality ?? null,
    },
    idempotencyKey: `ai:shadow:${p.studyInstanceUid}:${sig}`,
  });
}

async function markWorklistResourceError(
  studyInstanceUid: string,
  failureCode: string,
  detail: string,
): Promise<void> {
  try {
    const pointer = {
      source: "ai_shadow_resource_failure",
      clinicalStatus: "ERROR",
      failureCode,
      emptyReason: failureCode,
      emptyReasonLabel: detail.slice(0, 400),
      findingCount: 0,
      findings: "",
      impression: [],
      candidateCount: 0,
      quarantinedCount: 0,
      impressionCount: 0,
      imageCount: 0,
      degraded: true,
      updatedAt: new Date().toISOString(),
    };
    await db
      .update(radiologyWorklistTable)
      .set({
        aiDraftStatus: "ERROR",
        aiDraftJson: JSON.stringify(pointer),
      })
      .where(eq(radiologyWorklistTable.studyInstanceUID, studyInstanceUid));
  } catch {
    /* best-effort */
  }
}

export function makeAiShadowPipelineHandler(overrides: Partial<ShadowPipelineDeps> = {}): RadiologyJobHandler {
  const deps: ShadowPipelineDeps = { ...defaultDeps, ...overrides };
  return async (job) => {
    const payload = (job.payload ?? {}) as ShadowJobPayload;
    const uid = payload.studyInstanceUid;
    if (!uid) return { ok: false, detail: "invalid payload: studyInstanceUid required" };

    // 1. Snapshot — immutable; a changed instance set creates a NEW revision.
    const instances = await deps.listInstances(uid);
    if (instances.length === 0) {
      return { ok: false, detail: "no DICOM instances found for study (not yet arrived / not stable)" };
    }
    const manifest = buildSnapshotManifest(uid, instances);
    const [prev] = await db
      .select({
        contentHash: studySnapshotsTable.contentHash,
        revision: studySnapshotsTable.revision,
        instanceCount: studySnapshotsTable.instanceCount,
      })
      .from(studySnapshotsTable)
      .where(eq(studySnapshotsTable.studyInstanceUid, uid))
      .orderBy(desc(studySnapshotsTable.revision))
      .limit(1);
    const decision = decideRevision(prev ?? null, manifest);

    let snapshotId: number;
    let snapshotRevision: number;
    if (decision.kind === "unchanged") {
      const [existing] = await db
        .select({ id: studySnapshotsTable.id, revision: studySnapshotsTable.revision })
        .from(studySnapshotsTable)
        .where(and(eq(studySnapshotsTable.studyInstanceUid, uid), eq(studySnapshotsTable.contentHash, manifest.contentHash)))
        .limit(1);
      snapshotId = existing.id;
      snapshotRevision = existing.revision;
    } else {
      const revision = decision.kind === "new" ? 1 : decision.revision;
      if (decision.kind === "revision") {
        await db
          .update(studySnapshotsTable)
          .set({ isCurrent: false, supersededAt: new Date() })
          .where(and(eq(studySnapshotsTable.studyInstanceUid, uid), eq(studySnapshotsTable.isCurrent, true)));
      }
      const inserted = await db
        .insert(studySnapshotsTable)
        .values({
          studyInstanceUid: uid,
          radiologyStudyId: payload.radiologyStudyId ?? null,
          revision,
          contentHash: manifest.contentHash,
          seriesCount: manifest.seriesCount,
          instanceCount: manifest.instanceCount,
          instancesJson: manifest.instances,
          isCurrent: true,
        })
        .onConflictDoNothing({ target: [studySnapshotsTable.studyInstanceUid, studySnapshotsTable.contentHash] })
        .returning({ id: studySnapshotsTable.id, revision: studySnapshotsTable.revision });
      if (inserted.length > 0) {
        snapshotId = inserted[0].id;
        snapshotRevision = inserted[0].revision;
      } else {
        const [existing] = await db
          .select({ id: studySnapshotsTable.id, revision: studySnapshotsTable.revision })
          .from(studySnapshotsTable)
          .where(and(eq(studySnapshotsTable.studyInstanceUid, uid), eq(studySnapshotsTable.contentHash, manifest.contentHash)))
          .limit(1);
        snapshotId = existing.id;
        snapshotRevision = existing.revision;
      }
    }

    // 2. Canonical overnight vision policy (same as Production Auto Policy self-test).
    const modality = payload.modality ?? instances.find((i) => i.modality)?.modality ?? undefined;
    const { getOvernightVisionInferenceOptions } = await import("./overnightVisionConfig");
    const { preflightReduceImagesForContext } = await import("./productionVisionPolicy");
    const {
      recordOvernightResourceFailure,
      recordOvernightResourceSuccess,
      resourceStreakPatchFromOps,
    } = await import("./overnightOpsControls");
    const { saveOvernightOpsControls } = await import("./clinicalConfigService");
    const vision = await getOvernightVisionInferenceOptions();
    const policy = vision.policy;

    if (policy.overnightPaused) {
      return {
        ok: false,
        detail: policy.pauseReason ?? "OVERNIGHT AI PAUSED — RESOURCE FAILURE",
      };
    }

    const imageBudgetMax = policy.maxImages;
    let anchors = selectImageAnchors(instances, {
      strategy: "modality-aware",
      modality: modality ?? undefined,
      maxImages: imageBudgetMax,
    });

    // 3. Manifest idempotency — inputHash on STABLE inputs (not the resolved model).
    const inputHash = computeInputHash({
      snapshotContentHash: manifest.contentHash,
      modelVersion: P2_META.modelPolicyVersion,
      promptVersion: P2_META.promptVersion,
      knowledgePackVersion: P2_META.knowledgePackVersion,
      rulesVersion: P2_META.rulesVersion,
      measurementEngineVersion: P2_META.measurementEngineVersion,
      imageSelection: anchors.map((a) => ({ seriesUid: a.seriesUid, sopUid: a.sopUid, frameNumber: a.frameNumber })),
    });
    const existingManifest = await db
      .select({ id: aiProcessingManifestsTable.id })
      .from(aiProcessingManifestsTable)
      .where(eq(aiProcessingManifestsTable.inputHash, inputHash))
      .limit(1);
    if (existingManifest.length > 0) {
      return { ok: true, detail: `shadow no-op — manifest ${existingManifest[0].id} already exists for inputHash (snapshot rev ${snapshotRevision})` };
    }

    const startedAt = new Date();
    let rendered = await deps.renderAnchors(uid, anchors);
    if (rendered.length === 0) {
      return { ok: false, detail: "could not render DICOM images for AI (Orthanc DICOMweb/preview failed — check ORTHANC_INTERNAL_URL and credentials)" };
    }

    const requestedImages = rendered.length;
    const preflight = preflightReduceImagesForContext({
      requestedImages,
      numCtx: policy.numCtx,
      promptLength: 3500,
      outputReserveTokens: policy.maxTokens,
      minImages: 1,
      tokensPerImage: policy.tokensPerImage,
    });
    if (preflight.selectedImages < rendered.length) {
      rendered = rendered.slice(0, preflight.selectedImages);
      anchors = anchors.slice(0, preflight.selectedImages);
    }
    if (!preflight.fits && rendered.length <= 1) {
      try {
        const nextOps = recordOvernightResourceFailure(vision.ops, "CONTEXT_BUDGET_EXCEEDED");
        // Never pass full ops object — protected hold fields must not be clobbered.
        await saveOvernightOpsControls(resourceStreakPatchFromOps(nextOps), "shadow-preflight");
      } catch { /* best-effort */ }
      await markWorklistResourceError(uid, "CONTEXT_BUDGET_EXCEEDED", preflight.reasonForReduction ?? "context preflight failed");
      return {
        ok: false,
        detail: `CONTEXT_BUDGET_EXCEEDED requestedImages=${requestedImages} selectedImages=${preflight.selectedImages} num_ctx=${policy.numCtx} estTokens=${preflight.estimatedTokens}`,
      };
    }

    // 4. Inference via the AI Gateway seam (P2 / G7). Still shadow.
    // No `imageConsent`: this is a scheduled job with no clinician in the room,
    // which is precisely why its images stay local (PR-A).
    let { draft, provenance } = await deps.provider.infer({
      studyInstanceUid: uid,
      modality: modality ?? undefined,
      imageAnchors: anchors,
      images: rendered,
      jobReference: `ai_shadow_job:${job.id}`,
    });

    // One controlled recovery for GPU OOM / context: unload + fewer images, then stop.
    // Any resourceFailureCode must NOT become EMPTY/READY via degraded empty drafts.
    const resourceCode = provenance.resourceFailureCode;
    if (resourceCode === "GPU_OUT_OF_MEMORY" || resourceCode === "CONTEXT_BUDGET_EXCEEDED") {
      try {
        const { unloadOllamaModel } = await import("./ollamaRunnerDiagnostics");
        await unloadOllamaModel({ endpointUrl: policy.endpointUrl, model: policy.model });
      } catch { /* best-effort recycle */ }

      const reducedCount = Math.max(1, Math.floor(rendered.length / 2));
      if (reducedCount < rendered.length || resourceCode === "GPU_OUT_OF_MEMORY") {
        rendered = rendered.slice(0, Math.min(reducedCount, policy.safeMode ? 1 : reducedCount));
        anchors = anchors.slice(0, rendered.length);
        const second = await deps.provider.infer({
          studyInstanceUid: uid,
          modality: modality ?? undefined,
          imageAnchors: anchors,
          images: rendered,
          jobReference: `ai_shadow_job:${job.id}`,
        });
        draft = second.draft;
        provenance = {
          ...second.provenance,
          recoveredOnce: true,
          requestedImages,
          selectedImages: rendered.length,
          numCtx: policy.numCtx,
        };
      }
    }

    if (provenance.resourceFailureCode) {
      const code = provenance.resourceFailureCode;
      if (code === "GPU_OUT_OF_MEMORY" || code === "CONTEXT_BUDGET_EXCEEDED") {
        try {
          const nextOps = recordOvernightResourceFailure(
            vision.ops,
            code === "CONTEXT_BUDGET_EXCEEDED" ? "CONTEXT_BUDGET_EXCEEDED" : "GPU_OUT_OF_MEMORY",
          );
          await saveOvernightOpsControls(resourceStreakPatchFromOps(nextOps), "shadow-resource-fail");
        } catch { /* best-effort */ }
      }
      await markWorklistResourceError(
        uid,
        code,
        provenance.detail ?? code,
      );
      return {
        ok: false,
        detail: `${code}: ${provenance.detail ?? "provider resource/http failure"}`,
      };
    }

    try {
      const nextOps = recordOvernightResourceSuccess(vision.ops);
      if (nextOps.resourceFailStreak !== vision.ops.resourceFailStreak) {
        await saveOvernightOpsControls(resourceStreakPatchFromOps(nextOps), "shadow-success");
      }
    } catch { /* best-effort */ }

    // 5. Rules before AI (G9) — the deterministic Quality Engine over the draft.
    const quality = runDeterministicQuality(draft);

    // 6. Trust gauntlet (G9) — grounding + laterality + negation + contradiction;
    //    deterministic findings override AI; invalid findings are QUARANTINED.
    const snapInsts = manifest.instances.map((i) => ({ seriesUid: i.seriesUid, sopUid: i.sopUid }));
    const aiFindings: GauntletFinding[] = draft.findings.map((f) => ({
      key: f.key, text: f.text, laterality: f.laterality, negated: f.negated, evidence: f.evidence,
    }));
    const gauntlet = applyTrustGauntlet(aiFindings, snapInsts, draft.impression, []);
    const degraded = provenance.degraded || quality.degradeRecommended;

    // 7. Persist manifest (immutable) — records the REAL model version/digest.
    // inputHash is UNIQUE: if a concurrent job (that passed the pre-check above
    // before either inserted) already persisted this manifest, onConflictDoNothing
    // makes this run a clean no-op instead of duplicating the manifest + draft.
    const modelVersion = provenance.modelDigest ? `${provenance.modelVersion}@${provenance.modelDigest}` : provenance.modelVersion;
    const insertedManifest = await db
      .insert(aiProcessingManifestsTable)
      .values({
        studySnapshotId: snapshotId,
        studyInstanceUid: uid,
        snapshotContentHash: manifest.contentHash,
        modelVersion,
        promptVersion: P2_META.promptVersion,
        knowledgePackVersion: P2_META.knowledgePackVersion,
        rulesVersion: quality.report.ruleVersion || P2_META.rulesVersion,
        measurementEngineVersion: P2_META.measurementEngineVersion,
        imageSelectionJson: anchors,
        inputHash,
        degraded,
        startedAt,
        completedAt: new Date(),
      })
      // No-target ON CONFLICT DO NOTHING: catches the input_hash unique
      // violation when the index exists, and stays safe (plain insert) on a
      // legacy DB where the duplicate-guarded migration skipped creating it —
      // never a runtime "no matching ON CONFLICT constraint" error.
      .onConflictDoNothing()
      .returning({ id: aiProcessingManifestsTable.id });
    if (insertedManifest.length === 0) {
      return { ok: true, detail: `shadow no-op — concurrent job already persisted the manifest for this inputHash (snapshot rev ${snapshotRevision})` };
    }
    const manifestRow = insertedManifest[0];

    // 8. Persist shadow draft — valid + quarantined findings (nothing exposed).
    //
    // An attestation the row itself can answer, written from the fields the
    // gateway already established. Every value here is a number, a name or a
    // boolean: no prompt text, no model text, no patient data.
    //
    // It exists because on 2026-11-28 the ONLY way to tell "the lane worked
    // tonight" from "the lane skipped validation again" was to bundle the real
    // modules and run them inside the API container against the clinic's
    // Orthanc. `prompt_version` never changed, `model_digest` is NULL on every
    // row, and the free-text `detail` is not a column — so 634 rows said
    // `validated = true` while carrying zero findings, zero impression and
    // zero evidence that a model had ever been asked.
    const gatewayAttempts = provenance.attempts ?? 0;
    // Same rule the worklist pointer uses, so a row can never read READY on the
    // worklist while being unexportable (or the other way round).
    const usableDraft = hasUsableClinicalDraft({
      findings: gauntlet.valid,
      impression: draft.impression ?? [],
    });
    const attestation = {
      /** Did the gateway put the model's answer through its validation contract. */
      validationRan: gatewayAttempts > 0,
      gatewayAttempts,
      /** Did any radiologist-readable text survive the gauntlet. */
      usableDraft,
      /** Why the draft is empty, as named by the provider arm — never a sentence. */
      failureCode: provenance.failureCode ?? null,
      resourceFailureCode: provenance.resourceFailureCode ?? null,
      httpStatus: provenance.httpStatus ?? null,
      providerElapsedMs: provenance.elapsedMs ?? null,
      imagesRequested: provenance.requestedImages ?? null,
      imagesSent: provenance.selectedImages ?? null,
      numCtx: provenance.numCtx ?? null,
      recoveredOnce: provenance.recoveredOnce === true,
      modelVersion,
      promptVersion: P2_META.promptVersion,
    };
    // One verdict, read by both the column and the job's own summary line.
    const draftValidated = attestation.validationRan && attestation.usableDraft;
    const shadowDraftJson = {
      studyContext: draft.studyContext,
      findings: gauntlet.valid,
      quarantined: gauntlet.quarantined,
      measurements: draft.measurements,
      impression: draft.impression,
      qualityScore: quality.report.score,
      degraded,
      attestation,
    };
    // Immutable, versioned provisional report: regeneration inserts a NEW
    // version; the DB trigger forbids overwriting an old one. (study_uid, version)
    // is UNIQUE — if a concurrent job grabbed the same version number, retry with
    // the next one instead of silently creating a duplicate "v2" (P5 fix).
    const [csRow] = await db.select({ id: canonicalStudyTable.id }).from(canonicalStudyTable).where(eq(canonicalStudyTable.studyInstanceUid, uid)).limit(1);
    let draftRow: { id: number } | undefined;
    let version = 0;
    for (let attempt = 0; attempt < 6 && !draftRow; attempt++) {
      version = await getNextProvisionalVersion(uid);
      const insertedDraft = await db
        .insert(aiShadowDraftsTable)
        .values({
          version,
          manifestId: manifestRow.id,
          studySnapshotId: snapshotId,
          studyInstanceUid: uid,
          radiologyStudyId: payload.radiologyStudyId ?? null,
          canonicalStudyId: csRow?.id ?? null,
          snapshotRevision,
          aiJobId: job.id,
          modelDigest: provenance.modelDigest ?? null,
          promptVersion: P2_META.promptVersion,
          // The export gate, not a receipt. `interopService.buildInteropReport`
          // selects on `validated = true` and its own comment says an
          // unvalidated draft must never ship as SR/FHIR — so the constant this
          // used to be (true) made every degraded, empty draft exportable and
          // made the column read 100% forever. Honest verdict: the validation
          // contract ran on an answer, and readable text survived it.
          validated: draftValidated,
          source: degraded ? "ai_shadow_degraded" : "ai_shadow",
          draftJson: shadowDraftJson,
          findingCount: gauntlet.valid.length,
        })
        // No-target (see manifest insert): safe whether or not the unique
        // (study_instance_uid, version) index exists on this DB.
        .onConflictDoNothing()
        .returning({ id: aiShadowDraftsTable.id });
      draftRow = insertedDraft[0];
    }
    if (!draftRow) {
      return { ok: false, detail: `could not allocate a unique provisional version for ${uid} after retries (concurrent contention)` };
    }

    // 9. Persist evidence — from VALID findings only (grounded anchors).
    const evidenceRows = gauntlet.valid.flatMap((f) =>
      f.evidence.map((e) => ({
        draftId: draftRow.id,
        manifestId: manifestRow.id,
        findingKey: e.findingKey || f.key,
        evidenceType: e.evidenceType,
        seriesInstanceUid: e.seriesInstanceUid ?? null,
        sopInstanceUid: e.sopInstanceUid ?? null,
        frameNumber: e.frameNumber ?? null,
        measurementRef: e.measurementRef ?? null,
        confidence: e.confidence ?? null,
      })),
    );
    if (evidenceRows.length > 0) await db.insert(aiEvidenceTable).values(evidenceRows);

    // Morning worklist signal — clinicalStatus is READY only when there is
    // usable draft text (grounded findings and/or impression). Technical job
    // success with empty/quarantined content must NOT display as READY.
    // Human report drafts stay radiologist-owned (AiDraftPanel Accept → editor);
    // AI must never write radiology_report_drafts (aiIsolation guard).
    // Named cause of an unusable draft, kept out here so the job's own summary
    // line can carry it; the worklist pointer below is best-effort.
    let draftFailureCode: string | null = null;
    try {
      const findingsText = gauntlet.valid.map((f) => f.text).join("\n");
      const usability = classifyShadowDraftUsability({
        acceptedFindings: gauntlet.valid,
        quarantinedFindings: gauntlet.quarantined,
        impression: draft.impression ?? [],
        candidateCount: aiFindings.length,
        degraded,
        imageCount: rendered.length,
        providerFailure: { code: provenance.failureCode ?? null, detail: provenance.failureDetail ?? null },
      });
      draftFailureCode = usability.providerFailureCode;
      if (!usability.usable && usability.providerFailureCode) {
        logger.warn(
          {
            studyInstanceUid: uid,
            providerFailureCode: usability.providerFailureCode,
            providerFailureDetail: usability.providerFailureDetail,
            degraded,
            imageCount: rendered.length,
            numCtx: policy.numCtx,
            maxTokens: policy.maxTokens,
            model: policy.model,
          },
          "ai shadow pipeline produced an unusable draft",
        );
      }
      const pointer = buildWorklistAiDraftPointer({
        draftId: draftRow.id,
        version,
        source: degraded ? "ai_shadow_degraded" : "ai_shadow",
        findingsText,
        impression: draft.impression ?? [],
        usability,
        imageCount: rendered.length,
        modelVersion: provenance.modelVersion,
        degraded,
      });
      await db
        .update(radiologyWorklistTable)
        .set({
          aiDraftStatus: usability.clinicalStatus,
          aiDraftJson: JSON.stringify(pointer),
        })
        .where(eq(radiologyWorklistTable.studyInstanceUID, uid));
    } catch {
      /* worklist update is best-effort — shadow draft is already durable */
    }

    return {
      ok: true,
      detail: `shadow OK — rev ${snapshotRevision}, draft v${version} (#${draftRow.id}), manifest ${manifestRow.id}, valid ${gauntlet.valid.length}, quarantined ${gauntlet.quarantined.length}, degraded ${degraded}${draftFailureCode ? `, unusable because ${draftFailureCode}` : ""}, images ${rendered.length}/${policy.maxImages} (num_ctx=${policy.numCtx} ${policy.numCtxSource}; ${policy.imageCapReason}; preflight ${preflight.reasonForReduction ?? "no reduction"}; recovered=${Boolean(provenance.recoveredOnce)}; validated=${draftValidated} gateway_attempts=${gatewayAttempts}), model ${provenance.modelVersion}`,
    };
  };
}

export const aiShadowPipelineHandler = makeAiShadowPipelineHandler();
