/**
 * The provenance read against the clinic's real table shape: drafts written by the
 * shipping pipeline, then counted and compared by the code the admin panel calls.
 *
 * Why a DB suite and not only the classifier unit test: `count(*) filter (where …)`
 * over `model_digest`, and the "newest draft" ordering, are the parts that can be
 * quietly wrong. A `where model_digest is not null` on the *ordering* query instead
 * of the count makes the panel read a re-pull as UNCHANGED — the newest draft has no
 * digest, so it skips back to the last row that does and agrees with the box. Only a
 * real row with a NULL digest in the middle catches that, and that row is exactly
 * what a cloud-answered draft writes.
 *
 * The digest probe is injected, so no case opens a socket: what is proven here is
 * which endpoint and tag the reader asks, and what it does with the answer.
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import { db } from "@workspace/db";
import { radiologyWorklistTable, featureFlagsTable, aiShadowDraftsTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { makeAiShadowPipelineHandler } from "./shadowPipeline";
import { readOvernightModelProvenance } from "./schedulerService";
import { invalidateFeatureFlagCache } from "../featureFlags";
import type { ShadowInferenceProvider } from "./shadowInference";
import type { RadiologyJobRow } from "../radiologyJobs";
import { hasDatabaseUrl } from "../../testSupport/apiTestApp";

const SUITE = hasDatabaseUrl() ? describe : describe.skip;

const SERIES = "1.2.840.prov.series.1";
const SOP = "1.2.840.prov.sop.1";
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const TAG = "gemma3:12b";
const ENDPOINT = "http://172.16.1.140:11434";
const DIGEST_A = "sha256:7f3ac1e0d2b44c9a8e5b1102c4d6f0aa";
const DIGEST_B = "sha256:00112233445566778899aabbccddeeff";

function makeUid(tag: string) {
  return `1.2.840.prov.${tag}.${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
}

function providerFor(studyUid: string, digest: string | null): ShadowInferenceProvider {
  return {
    name: `prov-${studyUid}`,
    async infer() {
      return {
        draft: {
          studyContext: { studyInstanceUid: studyUid, modality: "MR", imageCount: 1 },
          findings: [],
          measurements: [],
          impression: ["No acute intracranial abnormality."],
        },
        // attempts=1 + readable text: an unpersisted draft proves nothing about the column.
        provenance: {
          modelVersion: TAG,
          modelDigest: digest,
          degraded: false,
          detail: `ok via ollama/${TAG}; gateway_attempts=1`,
          attempts: 1,
        },
      };
    },
  };
}

async function runJob(studyUid: string, digest: string | null) {
  const handler = makeAiShadowPipelineHandler({
    listInstances: async () => [
      { seriesUid: SERIES, sopUid: SOP, instanceNumber: 1, seriesNumber: 1 },
    ],
    renderAnchors: async () => [
      { seriesUid: SERIES, sopUid: SOP, frameNumber: 1, imageData: PIXEL },
    ],
    provider: providerFor(studyUid, digest),
  });
  return handler({
    id: 999701,
    payload: { studyInstanceUid: studyUid, modality: "MR", radiologyStudyId: null },
  } as unknown as RadiologyJobRow);
}

SUITE("the panel can say which model binary made the drafts", () => {
  const uidA = makeUid("a");
  const uidB = makeUid("b");
  const uidC = makeUid("c");
  const uidD = makeUid("d");
  const uidNone = makeUid("none");

  beforeAll(async () => {
    await db
      .insert(featureFlagsTable)
      .values({ key: "ff_radiology_ai", enabled: true, description: "model provenance" })
      .onConflictDoUpdate({
        target: featureFlagsTable.key,
        set: { enabled: true, updatedAt: new Date() },
      });
    invalidateFeatureFlagCache();

    for (const [uid, label] of [[uidA, "AAA"], [uidB, "BBB"], [uidC, "CCC"], [uidD, "DDD"]] as const) {
      await db.insert(radiologyWorklistTable).values({
        patientName: `PROV^${label}`,
        modality: "MR",
        studyDescription: "MRI BRAIN PLAIN",
        studyInstanceUID: uid,
        accessionNumber: `ACC-PROV-${uid}`,
        status: "STUDY_RECEIVED",
        aiDraftStatus: "NONE",
        dicomPatientId: `PROV^${label}`,
      });
    }

    // Written in this order on purpose: the newest row of the three is the one with
    // no digest, which is the state a skip-in-the-ordering query would hide. uidD
    // repeats uidA's binary so a `count(distinct)` mutation has something to get wrong.
    for (const [uid, digest] of [[uidA, DIGEST_A], [uidC, DIGEST_B], [uidB, null], [uidD, DIGEST_A]] as const) {
      const out = await runJob(uid, digest);
      expect(out.ok).toBe(true);
    }
  }, 120_000);

  it("reads the newest draft even when it records no digest", async () => {
    const probe = vi.fn(async () => DIGEST_A);
    const p = await readOvernightModelProvenance({
      tag: TAG,
      endpointUrl: ENDPOINT,
      windowHours: 24,
      studyInstanceUids: [uidA, uidB, uidC],
      probeDigest: probe,
    });
    expect(p.drafts).toBe(3);
    expect(p.rowsWithDigest).toBe(2);
    expect(p.distinctDigests).toBe(2);
    // Not DIGEST_B: the newest row is the one that records nothing.
    expect(p.lastDraftDigest).toBeNull();
    expect(p.lastDraftAt).toBeTruthy();
    // The outage state: earlier drafts are attributed, this one is not.
    expect(p.verdict).toBe("DIGEST_LOST");
    expect(p.verdictLabel).toContain("2 of 3 draft(s) in the last 24 h record a binary");
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(ENDPOINT, TAG);
  });

  it("compares the box against the newest recorded binary", async () => {
    const same = await readOvernightModelProvenance({
      tag: TAG,
      endpointUrl: ENDPOINT,
      studyInstanceUids: [uidA],
      probeDigest: async () => DIGEST_A,
    });
    expect(same.verdict).toBe("UNCHANGED");
    expect(same.verdictLabel).toContain("same binary the box runs for gemma3:12b now");

    const repulled = await readOvernightModelProvenance({
      tag: TAG,
      endpointUrl: ENDPOINT,
      studyInstanceUids: [uidA],
      probeDigest: async () => DIGEST_B,
    });
    expect(repulled.verdict).toBe("CHANGED");
    expect(repulled.verdictLabel).toMatch(/is not the one the newest draft/);
    // `ollama pull` changes the bytes under a fixed name: the whole point of #1507.
    expect(repulled.verdictLabel).toMatch(/came from the old one/);
  });

  it("counts binaries, not drafts, when two nights' rows share one model", async () => {
    // The suffix this suppresses is the sentence "2 different binaries produced drafts
    // inside this window", so counting rows where the distinct set belongs is the whole
    // difference between a stable lane and one that looks like it switched mid-window.
    const p = await readOvernightModelProvenance({
      tag: TAG,
      endpointUrl: ENDPOINT,
      studyInstanceUids: [uidA, uidD],
      probeDigest: async () => DIGEST_A,
    });
    expect(p.drafts).toBe(2);
    expect(p.rowsWithDigest).toBe(2);
    expect(p.distinctDigests).toBe(1);
    expect(p.verdict).toBe("UNCHANGED");
    expect(p.verdictLabel).not.toMatch(/different binaries/);

    const switched = await readOvernightModelProvenance({
      tag: TAG,
      endpointUrl: ENDPOINT,
      studyInstanceUids: [uidC, uidD],
      probeDigest: async () => DIGEST_B,
    });
    expect(switched.rowsWithDigest).toBe(2);
    expect(switched.distinctDigests).toBe(2);
    expect(switched.verdictLabel).toMatch(/2 different binaries produced drafts inside this window/);
  });

  it("reports the window as unrecorded when no draft carries a binary", async () => {
    const p = await readOvernightModelProvenance({
      tag: TAG,
      endpointUrl: ENDPOINT,
      studyInstanceUids: [uidB],
      probeDigest: async () => DIGEST_A,
    });
    expect(p.drafts).toBe(1);
    expect(p.rowsWithDigest).toBe(0);
    expect(p.verdict).toBe("NOT_RECORDED_YET");
  });

  it("calls a silent box silent instead of unchanged", async () => {
    const p = await readOvernightModelProvenance({
      tag: TAG,
      endpointUrl: ENDPOINT,
      studyInstanceUids: [uidA],
      probeDigest: async () => null,
    });
    expect(p.currentDigest).toBeNull();
    expect(p.verdict).toBe("BOX_SILENT");
    expect(p.verdictLabel).toContain("did not report a current digest");
  });

  it("scopes to the studies it was given instead of the shared database", async () => {
    const probe = vi.fn(async () => DIGEST_A);
    const empty = await readOvernightModelProvenance({
      tag: TAG,
      endpointUrl: ENDPOINT,
      studyInstanceUids: [uidNone],
      probeDigest: probe,
    });
    expect(empty.drafts).toBe(0);
    expect(empty.verdict).toBe("NO_DRAFTS");

    const whole = await readOvernightModelProvenance({
      tag: TAG,
      endpointUrl: ENDPOINT,
      windowHours: 24,
      probeDigest: probe,
    });
    // Every suite in this repo shares one database, so the unscoped window is a
    // bound, never an exact number — but it must see at least these three rows.
    expect(whole.drafts).toBeGreaterThanOrEqual(3);
    expect(whole.rowsWithDigest).toBeGreaterThanOrEqual(2);
    expect(whole.windowHours).toBe(24);
  });

  it("does not count an empty-string digest as a recorded binary", async () => {
    // `is not null` alone is the whole bug class: a writer that stores '' would make
    // the lane look fully attributed while naming no model at all.
    const [seed] = await db
      .select({ manifestId: aiShadowDraftsTable.manifestId, studySnapshotId: aiShadowDraftsTable.studySnapshotId })
      .from(aiShadowDraftsTable)
      .where(eq(aiShadowDraftsTable.studyInstanceUid, uidA))
      .limit(1);
    expect(seed, "no pipeline draft row to copy the foreign keys from").toBeTruthy();
    const uidBlank = makeUid("blank");
    await db.insert(aiShadowDraftsTable).values({
      version: 1,
      manifestId: seed!.manifestId,
      studySnapshotId: seed!.studySnapshotId,
      studyInstanceUid: uidBlank,
      snapshotRevision: 1,
      modelDigest: "",
      promptVersion: "p2",
      validated: true,
      source: "ai_shadow",
      draftJson: { attestation: { validationRan: true, usableDraft: true } },
      findingCount: 0,
    });

    const p = await readOvernightModelProvenance({
      tag: TAG,
      endpointUrl: ENDPOINT,
      studyInstanceUids: [uidBlank],
      probeDigest: async () => DIGEST_A,
    });
    expect(p.drafts).toBe(1);
    expect(p.rowsWithDigest).toBe(0);
    expect(p.distinctDigests).toBe(0);
    expect(p.lastDraftDigest).toBeNull();
    expect(p.verdict).toBe("NOT_RECORDED_YET");
  });

  it("asks the model server nothing when no tag is resolved", async () => {
    const probe = vi.fn(async () => DIGEST_A);
    const p = await readOvernightModelProvenance({
      tag: "   ",
      endpointUrl: ENDPOINT,
      studyInstanceUids: [uidA],
      probeDigest: probe,
    });
    expect(probe).not.toHaveBeenCalled();
    expect(p.currentDigest).toBeNull();
    expect(p.verdict).toBe("NOT_CONFIGURED");
    // The drafts are still counted: a missing tag explains the verdict, not the rows.
    expect(p.drafts).toBe(1);
  });
});
