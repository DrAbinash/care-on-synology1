/**
 * GET /api/ai/draft must say why a draft is empty.
 *
 * WHY THIS FILE EXISTS: every AI draft the clinic has ever stored is empty
 * (1,626 `ai_shadow_drafts` rows, 0 findings, all `ai_shadow_degraded`), and the
 * pipeline DID compute and persist a named cause for each one — but only on the
 * worklist pointer (`radiology_worklist.ai_draft_json`), which `/api/ai/draft`
 * never read. The reporting panel therefore showed "No grounded findings." with no
 * cause, while the worklist card showed the reason for the very same study.
 *
 * The route is expected to compose the sentence through
 * `shapeWorklistAiDraftViewer` — the same call the worklist card makes — so both
 * surfaces keep one vocabulary. Real shadow-pipeline run (dummy provider, real DB,
 * real pointer write), real route, real auth. A skip is not a pass: needs DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  aiEvidenceTable,
  aiFeaturePoliciesTable,
  aiShadowDraftsTable,
  featureFlagsTable,
  portalSessionsTable,
  radiologyWorklistTable,
  usersTable,
} from "@workspace/db/schema";
import { hasDatabaseUrl } from "../testSupport/apiTestApp";
import { invalidateFeatureFlagCache } from "../lib/featureFlags";
import { setMasterAiFlag } from "../lib/ai/clinicalConfigService";
import { makeAiShadowPipelineHandler } from "../lib/ai/shadowPipeline";
import type { ShadowInferenceProvider } from "../lib/ai/shadowInference";
import type { RadiologyJobRow } from "../lib/radiologyJobs";

const maybe = hasDatabaseUrl() ? describe : describe.skip;

/** The sentence `describeProviderFailure("PARSE_FAILED")` owes the radiologist. */
const PARSE_SENTENCE =
  "The model replied with text that could not be read as a structured draft.";
const STALE_SENTENCE = "stale pointer label that a usable draft must not inherit";

const onePng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function emptyProviderWith(code: string, detail: string): ShadowInferenceProvider {
  return {
    name: "vitest-empty-vision",
    async infer(input) {
      return {
        draft: {
          studyContext: {
            studyInstanceUid: input.studyInstanceUid,
            modality: input.modality,
            imageCount: input.imageAnchors.length,
          },
          findings: [],
          measurements: [],
          impression: [],
        },
        provenance: {
          modelVersion: "vitest-empty-v1",
          degraded: true,
          detail: "vitest: no usable model text",
          failureCode: code,
          failureDetail: detail,
        },
      };
    },
  };
}

const usableProvider: ShadowInferenceProvider = {
  name: "vitest-usable-vision",
  async infer(input) {
    return {
      draft: {
        studyContext: {
          studyInstanceUid: input.studyInstanceUid,
          modality: input.modality,
          imageCount: input.imageAnchors.length,
        },
        findings: [
          {
            key: "f0",
            text: "Brain parenchyma demonstrates normal signal intensity. Ventricles are normal in size.",
            laterality: "none",
            // Grounded against THIS run's rendered anchors (evidence.ts requires
            // seriesInstanceUid + sopInstanceUid), so this arm tests routing, not the gauntlet.
            evidence: [
              {
                findingKey: "f0",
                evidenceType: "image",
                seriesInstanceUid: input.imageAnchors[0]?.seriesUid,
                sopInstanceUid: input.imageAnchors[0]?.sopUid,
                confidence: 90,
              },
            ],
          },
        ],
        measurements: [],
        impression: ["Normal MRI brain study."],
      },
      provenance: { modelVersion: "vitest-usable-v1", degraded: false, detail: "vitest usable" },
    };
  },
};

function anchorsFor(seriesUid: string, sopUid: string) {
  return {
    listInstances: async () => [
      { seriesUid, sopUid, instanceNumber: 1, seriesNumber: 1 },
    ],
    renderAnchors: async () => [
      { seriesUid, sopUid, frameNumber: 1, imageData: onePng },
    ],
  };
}

maybe("GET /api/ai/draft names why a draft is empty", () => {
  const marker = `draftreason-${randomUUID().slice(0, 8)}`;
  const EMPTY_UID = `1.2.840.vitest.${marker}.empty`;
  const USABLE_UID = `1.2.840.vitest.${marker}.usable`;

  let app: Awaited<ReturnType<typeof import("../testSupport/apiTestApp").createTestApp>>;
  let token = "";
  let userId = 0;
  let emptyWorklistId = 0;
  let usableWorklistId = 0;
  let priorFlag: { enabled: boolean } | undefined;
  let priorPolicy: { enabled: boolean; mode: string } | undefined;

  async function runShadowPipeline(uid: string, provider: ShadowInferenceProvider) {
    const sop = `1.2.840.vitest.${marker}.${uid === EMPTY_UID ? "empty" : "usable"}.sop.1`;
    const handler = makeAiShadowPipelineHandler({
      ...anchorsFor(`1.2.840.vitest.${marker}.series.1`, sop),
      provider,
    });
    const job = {
      id: 990000 + Math.floor(Math.random() * 1000),
      payload: { studyInstanceUid: uid, modality: "MR", radiologyStudyId: null },
    } as unknown as RadiologyJobRow;
    const result = await handler(job);
    expect(result.ok).toBe(true);
  }

  beforeAll(async () => {
    const [flagRow] = await db
      .select({ enabled: featureFlagsTable.enabled })
      .from(featureFlagsTable)
      .where(eq(featureFlagsTable.key, "ff_radiology_ai"));
    priorFlag = flagRow;
    const [policyRow] = await db
      .select({ enabled: aiFeaturePoliciesTable.enabled, mode: aiFeaturePoliciesTable.mode })
      .from(aiFeaturePoliciesTable)
      .where(and(eq(aiFeaturePoliciesTable.scope, "global"), eq(aiFeaturePoliciesTable.scopeKey, "*")));
    priorPolicy = policyRow;

    await setMasterAiFlag(true, marker);

    const { createTestApp } = await import("../testSupport/apiTestApp");
    app = await createTestApp();

    const [user] = await db
      .insert(usersTable)
      .values({
        name: `${marker}-staff`,
        email: `${marker}-staff@vitest.invalid`,
        username: `${marker}-staff`,
        role: "doctor",
        permissions: JSON.stringify(["ai_reporting.use", "/radiology"]),
        pin: "0000",
        isActive: true,
      })
      .returning();
    userId = user.id;
    token = `vitest-${marker}-${randomUUID()}`;
    await db.insert(portalSessionsTable).values({
      token,
      scope: "staff",
      subjectId: userId,
      subjectName: user.name,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    for (const [uid, status] of [
      [EMPTY_UID, "STUDY_RECEIVED"],
      [USABLE_UID, "STUDY_RECEIVED"],
    ] as const) {
      const [row] = await db
        .insert(radiologyWorklistTable)
        .values({
          patientName: "VITEST^DRAFT^REASON",
          modality: "MR",
          studyDescription: "MRI BRAIN PLAIN",
          studyInstanceUID: uid,
          accessionNumber: `${marker}-${uid === EMPTY_UID ? "empty" : "usable"}`,
          status,
          aiDraftStatus: "NONE",
          dicomPatientId: `VITEST-${marker}`,
        })
        .returning({ id: radiologyWorklistTable.id });
      if (uid === EMPTY_UID) emptyWorklistId = row.id; else usableWorklistId = row.id;
    }
  }, 60_000);

  afterAll(async () => {
    for (const uid of [EMPTY_UID, USABLE_UID]) {
      await db.delete(aiEvidenceTable)
        .where(inArray(aiEvidenceTable.draftId,
          db.select({ id: aiShadowDraftsTable.id }).from(aiShadowDraftsTable).where(eq(aiShadowDraftsTable.studyInstanceUid, uid)),
        ))
        .catch(() => undefined);
      await db.delete(aiShadowDraftsTable).where(eq(aiShadowDraftsTable.studyInstanceUid, uid)).catch(() => undefined);
      await db.delete(radiologyWorklistTable).where(eq(radiologyWorklistTable.studyInstanceUID, uid)).catch(() => undefined);
    }
    await db.delete(portalSessionsTable).where(eq(portalSessionsTable.subjectId, userId)).catch(() => undefined);
    await db.delete(usersTable).where(eq(usersTable.id, userId)).catch(() => undefined);
    if (priorFlag) {
      await setMasterAiFlag(priorFlag.enabled, marker);
    } else {
      await db.delete(featureFlagsTable).where(eq(featureFlagsTable.key, "ff_radiology_ai")).catch(() => undefined);
      invalidateFeatureFlagCache();
    }
    if (priorPolicy) {
      const { setFeaturePolicy } = await import("../lib/ai/clinicalConfigService");
      await setFeaturePolicy("global", "*", priorPolicy.enabled, priorPolicy.mode, marker);
    } else {
      await db
        .delete(aiFeaturePoliciesTable)
        .where(and(eq(aiFeaturePoliciesTable.scope, "global"), eq(aiFeaturePoliciesTable.scopeKey, "*")))
        .catch(() => undefined);
    }
  });

  it("an empty degraded draft carries the pipeline's own sentence", async () => {
    await runShadowPipeline(EMPTY_UID, emptyProviderWith("PARSE_FAILED", "model output could not be parsed into usable draft sections"));

    const res = await request(app)
      .get(`/api/ai/draft?studyInstanceUid=${encodeURIComponent(EMPTY_UID)}`)
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.degraded).toBe(true);
    expect(res.body.findings).toEqual([]);
    expect(res.body.emptyReasonLabel).toBe(PARSE_SENTENCE);
  }, 120_000);

  it("a lost pointer still answers with the generic degraded sentence, never silence", async () => {
    await db
      .update(radiologyWorklistTable)
      .set({ aiDraftJson: null })
      .where(eq(radiologyWorklistTable.id, emptyWorklistId));

    const res = await request(app)
      .get(`/api/ai/draft?studyInstanceUid=${encodeURIComponent(EMPTY_UID)}`)
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.findings).toEqual([]);
    expect(res.body.emptyReasonLabel).toBe(
      "AI gateway degraded to an empty draft (provider/parse failure) — no usable findings or impression.",
    );
  }, 60_000);

  it("a usable draft never inherits a stale pointer label", async () => {
    await runShadowPipeline(USABLE_UID, usableProvider);
    const [wl] = await db
      .select({ json: radiologyWorklistTable.aiDraftJson })
      .from(radiologyWorklistTable)
      .where(eq(radiologyWorklistTable.id, usableWorklistId));
    const pointer = JSON.parse(wl.json ?? "{}") as Record<string, unknown>;
    pointer.emptyReasonLabel = STALE_SENTENCE;
    await db
      .update(radiologyWorklistTable)
      .set({ aiDraftJson: JSON.stringify(pointer) })
      .where(eq(radiologyWorklistTable.id, usableWorklistId));

    const res = await request(app)
      .get(`/api/ai/draft?studyInstanceUid=${encodeURIComponent(USABLE_UID)}`)
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect((res.body.findings ?? []).length).toBeGreaterThan(0);
    expect(res.body.emptyReasonLabel).toBeNull();
  }, 120_000);
});
