/**
 * AI draft read + feedback — DB layer (Phase P3 / Gate G11).
 *
 * Shapes the SHADOW draft (P1/P2 tables) for the workspace: grounded findings
 * only, evidence anchors, confidence, and provenance from the immutable manifest.
 * Records Accept/Edit/Ignore/Reject feedback for the learning aggregation. This
 * layer NEVER writes a report and NEVER signs — it is read + feedback only.
 */
import { db } from "@workspace/db";
import { aiShadowDraftsTable, aiProcessingManifestsTable, aiEvidenceTable, aiDraftFeedbackTable, radiologyWorklistTable } from "@workspace/db/schema";
import { desc, eq } from "drizzle-orm";

export interface WorkspaceDraftFinding {
  key: string;
  text: string;
  laterality?: string;
  evidence: Array<{ evidenceType: string; seriesInstanceUid?: string | null; sopInstanceUid?: string | null; frameNumber?: number | null; measurementRef?: string | null; confidence?: number | null }>;
}

export interface WorkspaceDraft {
  draftId: number;
  version: number;
  studyInstanceUid: string;
  status: "shadow" | "shadow_degraded";
  degraded: boolean;
  qualityScore: number | null;
  findings: WorkspaceDraftFinding[]; // grounded only
  quarantinedCount: number;
  measurements: Array<{ id: string; value: number; unit: string }>;
  impression: string[];
  provenance: {
    modelVersion: string;
    promptVersion: string;
    rulesVersion: string;
    degraded: boolean;
    createdAt: string;
  };
}

/** The latest shadow draft for a study, shaped for the workspace. Grounded
 *  findings only — the quarantined set is summarized as a count, never shown. */
export async function getLatestDraftForStudy(studyInstanceUid: string): Promise<WorkspaceDraft | null> {
  const [draft] = await db
    .select()
    .from(aiShadowDraftsTable)
    .where(eq(aiShadowDraftsTable.studyInstanceUid, studyInstanceUid))
    .orderBy(desc(aiShadowDraftsTable.version), desc(aiShadowDraftsTable.createdAt))
    .limit(1);
  if (!draft) return null;

  const [manifest] = await db
    .select()
    .from(aiProcessingManifestsTable)
    .where(eq(aiProcessingManifestsTable.id, draft.manifestId))
    .limit(1);

  const evidence = await db.select().from(aiEvidenceTable).where(eq(aiEvidenceTable.draftId, draft.id));
  const evidenceByFinding = new Map<string, WorkspaceDraftFinding["evidence"]>();
  for (const e of evidence) {
    if (!evidenceByFinding.has(e.findingKey)) evidenceByFinding.set(e.findingKey, []);
    evidenceByFinding.get(e.findingKey)!.push({
      evidenceType: e.evidenceType, seriesInstanceUid: e.seriesInstanceUid, sopInstanceUid: e.sopInstanceUid,
      frameNumber: e.frameNumber, measurementRef: e.measurementRef, confidence: e.confidence,
    });
  }

  const dj = (draft.draftJson ?? {}) as {
    findings?: Array<{ key: string; text: string; laterality?: string }>;
    quarantined?: unknown[];
    measurements?: Array<{ id: string; value: number; unit: string }>;
    impression?: string[];
    qualityScore?: number;
  };

  return {
    draftId: draft.id,
    version: draft.version,
    studyInstanceUid: draft.studyInstanceUid,
    status: draft.source === "ai_shadow_degraded" ? "shadow_degraded" : "shadow",
    degraded: draft.source === "ai_shadow_degraded",
    qualityScore: dj.qualityScore ?? null,
    findings: (dj.findings ?? []).map((f) => ({ key: f.key, text: f.text, laterality: f.laterality, evidence: evidenceByFinding.get(f.key) ?? [] })),
    quarantinedCount: Array.isArray(dj.quarantined) ? dj.quarantined.length : 0,
    measurements: dj.measurements ?? [],
    impression: dj.impression ?? [],
    provenance: {
      modelVersion: manifest?.modelVersion ?? "unknown",
      promptVersion: manifest?.promptVersion ?? "unknown",
      rulesVersion: manifest?.rulesVersion ?? "unknown",
      degraded: manifest?.degraded ?? false,
      createdAt: (manifest?.createdAt ?? draft.createdAt)?.toISOString?.() ?? String(draft.createdAt),
    },
  };
}

/**
 * The worklist AI pointer JSON for a study, or null.
 *
 * When the overnight pipeline gives up, it writes WHY to
 * `radiology_worklist.ai_draft_json` (`shadowPipeline.ts` →
 * `buildWorklistAiDraftPointer` / `markWorklistResourceError`) and writes an
 * empty `ai_shadow_drafts` row. The draft row itself has no reason column, so this
 * pointer is the only place a failed draft's cause survives.
 *
 * A stored `draft_json` that is not an object, or JSON that will not parse, yields
 * null rather than throwing: an unreadable reason must not take the draft with it.
 */
export async function getWorklistDraftPointer(studyInstanceUid: string): Promise<Record<string, unknown> | null> {
  const [row] = await db
    .select({ json: radiologyWorklistTable.aiDraftJson })
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.studyInstanceUID, studyInstanceUid))
    .orderBy(desc(radiologyWorklistTable.id))
    .limit(1);
  if (!row?.json) return null;
  try {
    const parsed: unknown = JSON.parse(row.json);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export async function recordDraftFeedback(input: {
  draftId: number;
  studyInstanceUid: string;
  findingKey?: string | null;
  action: "accept" | "edit" | "ignore" | "reject";
  editedText?: string | null;
  staffId?: number | null;
  // P4 / G21 — structured feedback dataset fields (analytics only; no retraining).
  reason?: string | null;
  laterality?: string | null;
  measurementRef?: string | null;
  confidence?: number | null;
  promptVersion?: string | null;
  modelVersion?: string | null;
}): Promise<void> {
  await db.insert(aiDraftFeedbackTable).values({
    draftId: input.draftId,
    studyInstanceUid: input.studyInstanceUid,
    findingKey: input.findingKey ?? null,
    action: input.action,
    editedText: input.editedText ?? null,
    staffId: input.staffId ?? null,
    reason: input.reason ?? null,
    laterality: input.laterality ?? null,
    measurementRef: input.measurementRef ?? null,
    confidence: input.confidence ?? null,
    promptVersion: input.promptVersion ?? null,
    modelVersion: input.modelVersion ?? null,
  });
}
