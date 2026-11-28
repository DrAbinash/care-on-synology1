/**
 * `ai_shadow_drafts.model_digest` is NULL on every row the clinic has ever written,
 * which does not merely leave a column empty: `compareAiVersions` derives
 * `provenance.modelChanged` from that column alone
 * (`artifacts/api-server/src/lib/ai/interop/aiComparison.ts:159`), so with both sides
 * NULL the audit signal "the model behind this study changed" is not unused — it is
 * structurally unable to become true, whatever gets swapped on the Ollama box.
 *
 * The producer half is `gatewayInferenceProvider.modelDigest.test.ts`; what a mocked
 * gateway cannot show is that the value survives the write. So this file runs the real
 * pipeline against a real database, reads the column back, and asks the consumer.
 *
 * `ai_shadow_drafts` carries a BEFORE UPDATE OR DELETE trigger
 * (`migrations/add_ai_provisional_report_versioning.sql:40-43`), so the rows written
 * here cannot be torn down and are not attempted: every uid is unique per run. The
 * worklist rows, which have no such guard, are deleted.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "@workspace/db";
import {
  radiologyWorklistTable,
  featureFlagsTable,
  aiShadowDraftsTable,
  aiProcessingManifestsTable,
} from "@workspace/db/schema";
import { eq, like } from "drizzle-orm";
import { makeAiShadowPipelineHandler } from "./shadowPipeline";
import { invalidateFeatureFlagCache } from "../featureFlags";
import { compareVersions } from "./interop/interopService";
import { compareAiVersions } from "./interop/aiComparison";
import type { ShadowInferenceProvider } from "./shadowInference";
import type { RadiologyJobRow } from "../radiologyJobs";
import { hasDatabaseUrl } from "../../testSupport/apiTestApp";

const SUITE = hasDatabaseUrl() ? describe : describe.skip;

const SERIES = "1.2.840.digest.series.1";
const SOP = "1.2.840.digest.sop.1";
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const MODEL = "gemma3:12b";
const DIGEST_A = "sha256:7f3ac1e0d2b44c9a8e5b1102c4d6f0aa";
const DIGEST_B = "sha256:00112233445566778899aabbccddeeff";

const uid = `1.2.840.digest.${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
const unknownUid = `${uid}.unknown`;

function providerFor(studyUid: string, digest: string | null): ShadowInferenceProvider {
  return {
    name: `digest-${studyUid}`,
    async infer() {
      return {
        draft: {
          studyContext: { studyInstanceUid: studyUid, modality: "MR", imageCount: 1 },
          findings: [],
          measurements: [],
          impression: ["No acute intracranial abnormality."],
        },
        // attempts=1 + readable text: the row has to reach the READY path, because a
        // draft the pipeline refuses to persist proves nothing about the column.
        provenance: {
          modelVersion: MODEL,
          modelDigest: digest,
          degraded: false,
          detail: `ok via ollama/${MODEL}; gateway_attempts=1`,
          attempts: 1,
        },
      };
    },
  };
}

async function runJob(studyUid: string, provider: ShadowInferenceProvider) {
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
    id: 999700,
    payload: { studyInstanceUid: studyUid, modality: "MR", radiologyStudyId: null },
  } as unknown as RadiologyJobRow);
}

async function addWorklistRow(studyUid: string, label: string) {
  await db.insert(radiologyWorklistTable).values({
    patientName: label,
    modality: "MR",
    studyDescription: "MRI BRAIN PLAIN",
    studyInstanceUID: studyUid,
    accessionNumber: `ACC-DIGEST-${studyUid}`,
    status: "STUDY_RECEIVED",
    aiDraftStatus: "NONE",
    dicomPatientId: label,
  });
}

async function draftRow(studyUid: string) {
  const [row] = await db
    .select()
    .from(aiShadowDraftsTable)
    .where(eq(aiShadowDraftsTable.studyInstanceUid, studyUid))
    .limit(1);
  expect(row, `no ai_shadow_drafts row written for ${studyUid}`).toBeTruthy();
  return row;
}

describe("what the audit signal can say about digests", () => {
  // The defect, asserted rather than assumed: two drafts of one study drawn from two
  // different binaries, both digests NULL, read as "nothing changed". This is the
  // state production has been in for the column's whole life, and it runs without a
  // database so the premise of the two cases below stays checked even on a machine
  // that cannot open Postgres.
  it("CONTROL: two NULL digests are no model change", () => {
    const draft = { findings: [], measurements: [], impression: ["x"] };
    const cmp = compareAiVersions(
      { version: 1, modelDigest: null, promptVersion: "p1", draft } as never,
      { version: 2, modelDigest: null, promptVersion: "p1", draft } as never,
    );
    expect(cmp.provenance.modelChanged).toBe(false);
  });

  it("says model changed as soon as the column carries two different binaries", () => {
    const draft = { findings: [], measurements: [], impression: ["x"] };
    const cmp = compareAiVersions(
      { version: 1, modelDigest: DIGEST_A, promptVersion: "p1", draft } as never,
      { version: 2, modelDigest: DIGEST_B, promptVersion: "p1", draft } as never,
    );
    expect(cmp.provenance.modelChanged).toBe(true);
  });
});

SUITE("the model binary that answered is recorded on the draft row", () => {
  beforeAll(async () => {
    await db
      .insert(featureFlagsTable)
      .values({ key: "ff_radiology_ai", enabled: true, description: "draft digest" })
      .onConflictDoUpdate({
        target: featureFlagsTable.key,
        set: { enabled: true, updatedAt: new Date() },
      });
    invalidateFeatureFlagCache();
    await addWorklistRow(uid, "DIGEST^PROVENANCE");
    await addWorklistRow(unknownUid, "DIGEST^UNKNOWN");
  }, 120_000);

  afterAll(async () => {
    await db
      .delete(radiologyWorklistTable)
      .where(like(radiologyWorklistTable.studyInstanceUID, "1.2.840.digest.%"));
  });

  it("writes the digest the box reported into the column the audit reads", async () => {
    const result = await runJob(uid, providerFor(uid, DIGEST_A));
    expect(result.ok).toBe(true);

    const row = await draftRow(uid);
    // The whole point: a value the read path can compare, not a sentence inside
    // `detail` that only a human reading the worklist pointer would ever see.
    expect(row.modelDigest).toBe(DIGEST_A);
    expect(row.validated).toBe(true);

    // The manifest is the immutable half of the same fact, and it splices the digest
    // onto the tag (`shadowPipeline.ts:351`), so the two records cannot drift apart.
    const [manifest] = await db
      .select({ modelVersion: aiProcessingManifestsTable.modelVersion })
      .from(aiProcessingManifestsTable)
      .where(eq(aiProcessingManifestsTable.id, row.manifestId));
    expect(manifest.modelVersion).toBe(`${MODEL}@${DIGEST_A}`);
  }, 120_000);

  it("reaches the consumer: compareVersions reports the binary change", async () => {
    const first = await draftRow(uid);

    // Second version of the same study, same tag, different binary — exactly what an
    // `ollama pull` does, and the event this column exists to catch.
    const [second] = await db
      .insert(aiShadowDraftsTable)
      .values({
        version: 2,
        manifestId: first.manifestId,
        studySnapshotId: first.studySnapshotId,
        studyInstanceUid: uid,
        snapshotRevision: first.snapshotRevision,
        modelDigest: DIGEST_B,
        promptVersion: first.promptVersion,
        validated: true,
        source: "ai_shadow",
        draftJson: first.draftJson,
        findingCount: first.findingCount,
      })
      .returning({ id: aiShadowDraftsTable.id });

    const cmp = await compareVersions(uid, 1, 2);
    expect(cmp).toBeTruthy();
    expect(cmp!.provenance.modelChanged).toBe(true);
    expect(cmp!.provenance.fromModelDigest).toBe(DIGEST_A);
    expect(cmp!.provenance.toModelDigest).toBe(DIGEST_B);
    expect(second.id).toBeTruthy();
  }, 120_000);

  it("keeps an unanswerable digest NULL and still drafts the study", async () => {
    // The box not answering (tag absent from `/api/tags`, probe timed out) must not
    // invent a value: "" is `norm()`-equal to nothing yet reads as a change against a
    // later NULL, so every subsequent draft would report a model swap that never
    // happened. And the study itself must not be spent on a provenance gap.
    const run = await runJob(unknownUid, providerFor(unknownUid, null));
    expect(run.ok).toBe(true);

    const row = await draftRow(unknownUid);
    expect(row.modelDigest).toBeNull();
    expect(row.validated).toBe(true);

    const [manifest] = await db
      .select({ modelVersion: aiProcessingManifestsTable.modelVersion })
      .from(aiProcessingManifestsTable)
      .where(eq(aiProcessingManifestsTable.id, row.manifestId));
    expect(manifest.modelVersion).toBe(MODEL);
  }, 120_000);
});
