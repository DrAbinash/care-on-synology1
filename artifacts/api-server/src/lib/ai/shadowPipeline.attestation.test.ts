/**
 * Whether the overnight lane worked is a question the draft row has to answer by
 * itself, because on 2026-11-28 nothing in the row did: `validated` was the
 * constant `true`, `prompt_version` never moved, `model_digest` was NULL on every
 * row, and the one honest fact ("gateway_attempts=0") lived inside a free-text
 * `detail` string on the provider, not on the draft at all. That is why proving
 * #1494 needed a hand-bundled script run inside the API container against the
 * clinic's own Orthanc instead of a SELECT.
 *
 * Pins the two halves of the fix end to end, provider provenance -> row:
 *   1. `draft_json.attestation` records whether the validation contract ran.
 *   2. `validated` is the export gate `interopService.buildInteropReport` selects
 *      on, so it stops saying yes to a draft that was never checked, and to one
 *      that has no readable text.
 *
 * Three shapes, all of them real in the clinic's own history:
 *   attempts=0 degraded  — the stale-breaker skip that spent 100 days of studies
 *   attempts=1 empty     — the model answered, validation ran, nothing was said
 *   attempts=1 with text — a draft a radiologist can use
 */
import { describe, it, expect, beforeAll } from "vitest";
import { db } from "@workspace/db";
import { radiologyWorklistTable, featureFlagsTable, aiShadowDraftsTable } from "@workspace/db/schema";
import { desc, eq } from "drizzle-orm";
import { makeAiShadowPipelineHandler } from "./shadowPipeline";
import { invalidateFeatureFlagCache } from "../featureFlags";
import type { ShadowInferenceProvider, ShadowInferenceOutput } from "./shadowInference";
import type { RadiologyJobRow } from "../radiologyJobs";
import { hasDatabaseUrl } from "../../testSupport/apiTestApp";

const SUITE = hasDatabaseUrl() ? describe : describe.skip;

const SERIES = "1.2.840.attest.series.1";
const SOP = "1.2.840.attest.sop.1";
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeUid(tag: string) {
  return `1.2.840.attest.${tag}.${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
}

function providerReturning(
  uid: string,
  provenance: ShadowInferenceOutput["provenance"],
  impression: string[],
): ShadowInferenceProvider {
  return {
    name: `attest-${uid}`,
    async infer() {
      return {
        draft: {
          studyContext: { studyInstanceUid: uid, modality: "MR", imageCount: 1 },
          findings: [],
          measurements: [],
          impression,
        },
        provenance,
      };
    },
  };
}

async function runJob(uid: string, provider: ShadowInferenceProvider) {
  const handler = makeAiShadowPipelineHandler({
    listInstances: async () => [
      { seriesUid: SERIES, sopUid: SOP, instanceNumber: 1, seriesNumber: 1 },
    ],
    renderAnchors: async () => [
      { seriesUid: SERIES, sopUid: SOP, frameNumber: 1, imageData: PIXEL },
    ],
    provider,
  });
  return handler({
    id: 999600,
    payload: { studyInstanceUid: uid, modality: "MR", radiologyStudyId: null },
  } as unknown as RadiologyJobRow);
}

type Attestation = {
  validationRan: boolean;
  gatewayAttempts: number;
  usableDraft: boolean;
  failureCode: string | null;
  modelVersion: string | null;
  promptVersion: string | null;
};

async function draftRowFor(uid: string) {
  const [row] = await db
    .select({
      validated: aiShadowDraftsTable.validated,
      source: aiShadowDraftsTable.source,
      findingCount: aiShadowDraftsTable.findingCount,
      draftJson: aiShadowDraftsTable.draftJson,
    })
    .from(aiShadowDraftsTable)
    .where(eq(aiShadowDraftsTable.studyInstanceUid, uid))
    .orderBy(desc(aiShadowDraftsTable.version))
    .limit(1);
  expect(row, `no ai_shadow_drafts row written for ${uid}`).toBeTruthy();
  const json = row.draftJson as { attestation?: Attestation; impression?: string[]; degraded?: boolean };
  return { validated: row.validated, source: row.source, attestation: json.attestation, json };
}

async function worklistFor(uid: string) {
  const [row] = await db
    .select({
      aiDraftStatus: radiologyWorklistTable.aiDraftStatus,
      aiDraftJson: radiologyWorklistTable.aiDraftJson,
    })
    .from(radiologyWorklistTable)
    .where(eq(radiologyWorklistTable.studyInstanceUID, uid))
    .limit(1);
  return { status: row?.aiDraftStatus, pointer: JSON.parse(row?.aiDraftJson ?? "{}") as Record<string, unknown> };
}

SUITE("an overnight draft attests to what was actually validated", () => {
  const skippedUid = makeUid("skipped");
  const emptyUid = makeUid("empty");
  const usableUid = makeUid("usable");

  beforeAll(async () => {
    await db
      .insert(featureFlagsTable)
      .values({ key: "ff_radiology_ai", enabled: true, description: "draft attestation" })
      .onConflictDoUpdate({
        target: featureFlagsTable.key,
        set: { enabled: true, updatedAt: new Date() },
      });
    invalidateFeatureFlagCache();

    for (const [uid, name] of [
      [skippedUid, "ATTEST^SKIPPED"],
      [emptyUid, "ATTEST^EMPTY"],
      [usableUid, "ATTEST^USABLE"],
    ] as const) {
      await db.insert(radiologyWorklistTable).values({
        patientName: name,
        modality: "MR",
        studyDescription: "MRI BRAIN PLAIN",
        studyInstanceUID: uid,
        accessionNumber: `ACC-ATTEST-${uid}`,
        status: "STUDY_RECEIVED",
        aiDraftStatus: "NONE",
        dicomPatientId: name,
      });
    }
  }, 120_000);

  it("marks the never-validated draft unvalidated and says so in the row", async () => {
    const result = await runJob(
      skippedUid,
      providerReturning(skippedUid, {
        modelVersion: "gemma3:12b",
        degraded: true,
        detail: "all providers failed/invalid — deterministic-only; gateway_attempts=0",
        failureCode: "PARSE_FAILED",
        attempts: 0,
      }, []),
    );

    expect(result.ok).toBe(true);

    const { validated, attestation } = await draftRowFor(skippedUid);
    // The signature of the 100-day defect: an answer was in hand and the gateway
    // never looked at it. Before this field existed nothing on the row said so.
    expect(attestation).toBeTruthy();
    expect(attestation!.validationRan).toBe(false);
    expect(attestation!.gatewayAttempts).toBe(0);
    expect(attestation!.usableDraft).toBe(false);
    expect(attestation!.failureCode).toBe("PARSE_FAILED");
    expect(attestation!.modelVersion).toBe("gemma3:12b");
    expect(typeof attestation!.promptVersion).toBe("string");

    // interopService.buildInteropReport selects on this, so an unchecked draft is
    // no longer exportable as SR/FHIR.
    expect(validated).toBe(false);
    // The job's own summary line carries the verdict: a nightly probe reading the
    // queue needs no database access to see a skip.
    expect(result.detail).toContain("validated=false gateway_attempts=0");
  }, 120_000);

  it("does not reward a bare attempt: validation ran but produced no text", async () => {
    const result = await runJob(
      emptyUid,
      providerReturning(emptyUid, {
        modelVersion: "gemma3:12b",
        degraded: false,
        detail: "ok via ollama/gemma3:12b; gateway_attempts=1",
        attempts: 1,
      }, []),
    );

    expect(result.ok).toBe(true);

    const { validated, attestation } = await draftRowFor(emptyUid);
    // Distinguishes "the model had nothing to say" from "nobody looked": the
    // attempt is recorded, and the draft is still not exportable, because a
    // validated-but-empty draft is not something to sign out.
    expect(attestation!.validationRan).toBe(true);
    expect(attestation!.gatewayAttempts).toBe(1);
    expect(attestation!.usableDraft).toBe(false);
    expect(validated).toBe(false);
    expect(result.detail).toContain("validated=false gateway_attempts=1");
  }, 120_000);

  it("validates a draft that was checked and has readable text", async () => {
    const result = await runJob(
      usableUid,
      providerReturning(
        usableUid,
        {
          modelVersion: "gemma3:12b",
          degraded: false,
          detail: "ok via ollama/gemma3:12b; gateway_attempts=1",
          attempts: 1,
        },
        ["No acute intracranial abnormality."],
      ),
    );

    expect(result.ok).toBe(true);

    const { validated, attestation } = await draftRowFor(usableUid);
    expect(attestation!.validationRan).toBe(true);
    expect(attestation!.usableDraft).toBe(true);
    expect(validated).toBe(true);
    expect(result.detail).toContain("validated=true gateway_attempts=1");

    // The two verdicts cannot disagree: a row the radiologist is told is READY is
    // a row the export gate accepts, and vice versa.
    const { status } = await worklistFor(usableUid);
    expect(status).toBe("READY");
  }, 120_000);

  it("agrees with the worklist verdict on the skipped draft", async () => {
    const { status, pointer } = await worklistFor(skippedUid);
    expect(status).toBe("EMPTY");
    expect(pointer.providerFailureCode).toBe("PARSE_FAILED");
    const { validated } = await draftRowFor(skippedUid);
    expect(validated).toBe(false);
  }, 120_000);
});
