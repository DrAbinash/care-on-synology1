/**
 * The yield read against the clinic's real table shape: drafts written by the
 * shipping pipeline, counted by the SQL the admin panel calls. This is the leg
 * that proves the jsonb attestation is actually queryable — a classifier unit
 * test cannot see whether `draft_json -> 'attestation' ->> 'validationRan'` is
 * the right path, and a wrong path reads "0 drafts" as a healthy night.
 *
 * Counts are asserted as bounds, not exact numbers: every suite in this repo
 * shares one database, so the attestation suite's rows are here too.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { db } from "@workspace/db";
import { featureFlagsTable } from "@workspace/db/schema";
import { makeAiShadowPipelineHandler } from "./shadowPipeline";
import { readOvernightDraftYield } from "./schedulerService";
import { invalidateFeatureFlagCache } from "../featureFlags";
import type { ShadowInferenceProvider, ShadowInferenceOutput } from "./shadowInference";
import type { RadiologyJobRow } from "../radiologyJobs";
import { hasDatabaseUrl } from "../../testSupport/apiTestApp";

const SUITE = hasDatabaseUrl() ? describe : describe.skip;

const SERIES = "1.2.840.yield.series.1";
const SOP = "1.2.840.yield.sop.1";
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeUid(tag: string) {
  return `1.2.840.yield.${tag}.${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
}

function providerReturning(uid: string, provenance: ShadowInferenceOutput["provenance"], impression: string[]): ShadowInferenceProvider {
  return {
    name: `yield-${uid}`,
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
    listInstances: async () => [{ seriesUid: SERIES, sopUid: SOP, instanceNumber: 1, seriesNumber: 1 }],
    renderAnchors: async () => [{ seriesUid: SERIES, sopUid: SOP, frameNumber: 1, imageData: PIXEL }],
    provider,
  });
  return handler({
    id: 999700,
    payload: { studyInstanceUid: uid, modality: "MR", radiologyStudyId: null },
  } as unknown as RadiologyJobRow);
}

SUITE("the panel can count what the lane validated", () => {
  const usableUid = makeUid("usable");
  const skippedUid = makeUid("skipped");

  beforeAll(async () => {
    await db
      .insert(featureFlagsTable)
      .values({ key: "ff_radiology_ai", enabled: true, description: "draft yield" })
      .onConflictDoUpdate({
        target: featureFlagsTable.key,
        set: { enabled: true, updatedAt: new Date() },
      });
    invalidateFeatureFlagCache();

    for (const uid of [usableUid, skippedUid]) {
      const { radiologyWorklistTable } = await import("@workspace/db/schema");
      await db.insert(radiologyWorklistTable).values({
        patientName: `YIELD^${uid.slice(-6)}`,
        modality: "MR",
        studyDescription: "MRI BRAIN PLAIN",
        studyInstanceUID: uid,
        accessionNumber: `ACC-YIELD-${uid}`,
        status: "STUDY_RECEIVED",
        aiDraftStatus: "NONE",
        dicomPatientId: `YIELD^${uid.slice(-6)}`,
      });
    }

    const usable = await runJob(
      usableUid,
      providerReturning(usableUid, { modelVersion: "gemma3:12b", degraded: false, detail: "ok; gateway_attempts=1", attempts: 1 }, [
        "No acute intracranial abnormality.",
      ]),
    );
    const skipped = await runJob(
      skippedUid,
      providerReturning(skippedUid, { modelVersion: "gemma3:12b", degraded: true, detail: "gateway_attempts=0", failureCode: "PARSE_FAILED", attempts: 0 }, []),
    );
    expect(usable.ok).toBe(true);
    expect(skipped.ok).toBe(true);
  }, 120_000);

  it("counts exactly the drafts these two studies wrote", async () => {
    const y = await readOvernightDraftYield(24, [usableUid, skippedUid]);

    // Exact, not bounded: one validated draft and one the gateway never looked at.
    expect(y.drafts).toBe(2);
    expect(y.attested).toBe(2);
    expect(y.validated).toBe(1);
    expect(y.skippedValidation).toBe(1);
    expect(y.noUsableText).toBe(0);
    // The 100-day state — `validated = true` with nothing behind it — is zero here.
    expect(y.inconsistent).toBe(0);
    expect(y.verdict).toBe("PARTIAL");
    expect(y.verdictLabel).toContain("1 of 2 draft(s) in the last 24 h were validated");
    expect(y.verdictLabel).toContain("1 skipped validation");
  });

  it("answers for the whole window without an attestation-path typo", async () => {
    const scoped = await readOvernightDraftYield(24, [usableUid, skippedUid]);
    const window = await readOvernightDraftYield(24);

    expect(window.drafts).toBeGreaterThanOrEqual(scoped.drafts);
    expect(window.validated).toBeGreaterThanOrEqual(scoped.validated);
    // A wrong jsonb path is the silent failure mode of this query: every count
    // reads zero and the panel says nothing was written tonight.
    expect(window.attested).toBeGreaterThan(0);
    expect(window.windowHours).toBe(24);
    expect(window.verdictLabel).toContain("last 24 h");
  });
});
