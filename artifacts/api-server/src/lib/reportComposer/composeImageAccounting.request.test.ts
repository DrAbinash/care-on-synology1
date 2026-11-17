/**
 * The compose worker's image accounting, end to end.
 *
 * PR1's two headline claims live in different layers: the resolver decides which
 * selected pictures reach the model, and `jobService` decides what the reviewing
 * radiologist is told about that decision. A unit test of either one stays green
 * while the other forgets to carry the field — which is the exact failure this
 * repo has hit repeatedly (a provenance key the engine wrote and the row never
 * stored, a row that stored it and a panel that never read it).
 *
 * So this runs the REAL worker over REAL rows and REAL files on disk, with only
 * the generation step fabricated. `resolveSelectedKeyImages` is deliberately NOT
 * mocked: every branch under test is a condition on a stored file.
 *
 * Skips without DATABASE_URL. A skipped file is not a pass — check the [SKIP] line.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  aiReportComposeJobsTable,
  patientsTable,
  radiologyReportDraftsTable,
  radiologyReportKeyImagesTable,
  radiologyStudiesTable,
  radiologyWorklistTable,
} from "@workspace/db/schema";
import { hasDatabaseUrl } from "../../testSupport/apiTestApp";
import { FROZEN_KEY_IMAGE_DIR } from "../frozenKeyImages";
import { parseComposerSnapshot, type ComposerInputSnapshot } from "./types";

const { resolveComposerRuntime, resolveComposerProvider, composeMock, resolveTaskRoute } =
  vi.hoisted(() => ({
    resolveComposerRuntime: vi.fn(),
    resolveComposerProvider: vi.fn(),
    composeMock: vi.fn(),
    resolveTaskRoute: vi.fn(),
  }));

vi.mock("../voiceReportComposer/runtimeConfig", () => ({ resolveComposerRuntime }));
vi.mock("../ssrf/ollamaUrlGuard", () => ({
  validateOllamaUrl: vi.fn(() => ({ ok: true as const })),
}));
vi.mock("./visionCapability", () => ({
  assertVisionCapableModel: vi.fn(async () => ({ ok: true as const })),
  suggestVisionCapableLocalModels: vi.fn(async () => [] as string[]),
  __resetVisionCapabilityCacheForTests: vi.fn(),
}));
vi.mock("@workspace/ai-providers", async () => {
  const actual = await vi.importActual<typeof import("@workspace/ai-providers")>(
    "@workspace/ai-providers",
  );
  return { ...actual, resolveTaskRoute };
});
vi.mock("./providers", async () => {
  const actual = await vi.importActual<typeof import("./providers")>("./providers");
  return {
    ...actual,
    resolveComposerProvider,
    assertComposerProviderPolicy: vi.fn(() => ({ ok: true as const })),
  };
});

const marker = `vitest-imgacct-${randomUUID().slice(0, 8)}`;

// Real JPEG bytes: the resolver's gate is the stored extension, but bytes that
// could not be a picture would make this a lie about a clinic capture.
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGcP//Z",
  "base64",
);

/** The model the radiologist named in the workspace picker for this one draft. */
const SESSION_MODEL = "gemma3:12b";
/** What Settings holds as the clinic-wide composer/vision model — deliberately different. */
const SETTINGS_MODEL = "qwen3:14b";

function modelDraft(findings: string) {
  return {
    ok: true,
    text: JSON.stringify({ findings, impression: "Impression.", recommendation: "", warnings: [] }),
    provider: "ollama",
    model: SESSION_MODEL,
    latencyMs: 10,
    execution: "LOCAL",
  } as never;
}

describe.skipIf(!hasDatabaseUrl())("the compose worker's image accounting (DB, real files)", () => {
  const cleanup = {
    jobIds: [] as number[],
    imageIds: [] as number[],
    draftIds: [] as number[],
    worklistIds: [] as number[],
    studyIds: [] as number[],
    patientIds: [] as number[],
    files: [] as string[],
  };
  let worklistId = 0;
  let draftId = 0;
  let readableA = 0;
  let readableB = 0;
  let missingId = 0;
  const CAPTIONS: Record<number, string> = {};

  async function putFile(name: string): Promise<string> {
    await fs.mkdir(FROZEN_KEY_IMAGE_DIR, { recursive: true });
    const abs = path.join(FROZEN_KEY_IMAGE_DIR, name);
    await fs.writeFile(abs, JPEG);
    cleanup.files.push(abs);
    return `/uploads/radiology-key-images/${name}`;
  }

  async function addImage(imageUrl: string, caption: string): Promise<number> {
    const [row] = await db
      .insert(radiologyReportKeyImagesTable)
      .values({
        draftId,
        studyId: worklistId,
        patientId: null,
        imageUrl,
        thumbnailUrl: imageUrl,
        caption,
        sourceType: "UPLOAD",
      })
      .returning();
    cleanup.imageIds.push(row.id as number);
    return row.id as number;
  }

  beforeAll(async () => {
    const [patient] = await db
      .insert(patientsTable)
      .values({
        patientId: `MRN-${marker}`,
        firstName: "Synthetic",
        lastName: "ImageAccounting",
        dateOfBirth: "1968-05-02",
        gender: "F",
        phone: "0000000000",
      })
      .returning();
    cleanup.patientIds.push(patient.id as number);

    const [study] = await db
      .insert(radiologyStudiesTable)
      .values({
        accessionNumber: `ACC-${marker}`,
        patientId: patient.id,
        testId: 1,
        modality: "MR",
        department: "MRI",
        status: "acquired",
        studyInstanceUid: `1.2.826.vitest.imgacct.${marker}`,
      })
      .returning();
    cleanup.studyIds.push(study.id as number);

    const [wl] = await db
      .insert(radiologyWorklistTable)
      .values({
        patientName: "Synthetic ImageAccounting",
        patientId: patient.id,
        studyId: study.id,
        patientMatchStatus: "MATCHED",
        modality: "MR",
        studyDescription: "MRI LS SPINE",
        studyInstanceUID: `1.2.826.vitest.imgacct.${marker}`,
        accessionNumber: `ACC-${marker}`,
        status: "STUDY_RECEIVED",
      })
      .returning();
    worklistId = wl.id as number;
    cleanup.worklistIds.push(worklistId);

    const [draft] = await db
      .insert(radiologyReportDraftsTable)
      .values({
        studyId: worklistId,
        worklistId,
        patientId: patient.id,
        modality: "MR",
        status: "DRAFT",
        rawFindings: "Modic type 1 change at L4-L5.",
      })
      .returning();
    draftId = draft.id as number;
    cleanup.draftIds.push(draftId);

    // The order is the radiologist's click order: usable, unusable, usable. The
    // middle position is the point — a first-failure return used to throw away
    // the THIRD image as well, which a trailing-missing-file fixture would not show.
    readableA = await addImage(await putFile(`${marker}-a.jpg`), "Sagittal T2 midline");
    missingId = await addImage(`/uploads/radiology-key-images/${marker}-gone.jpg`, "Axial T2 at L4-L5");
    readableB = await addImage(await putFile(`${marker}-b.jpg`), "Axial T2 at L5-S1");
    CAPTIONS[readableA] = "Sagittal T2 midline";
    CAPTIONS[missingId] = "Axial T2 at L4-L5";
    CAPTIONS[readableB] = "Axial T2 at L5-S1";
  });

  afterAll(async () => {
    if (cleanup.jobIds.length) {
      await db.delete(aiReportComposeJobsTable).where(inArray(aiReportComposeJobsTable.id, cleanup.jobIds));
    }
    if (cleanup.imageIds.length) {
      await db.delete(radiologyReportKeyImagesTable).where(inArray(radiologyReportKeyImagesTable.id, cleanup.imageIds));
    }
    if (cleanup.draftIds.length) {
      await db.delete(radiologyReportDraftsTable).where(inArray(radiologyReportDraftsTable.id, cleanup.draftIds));
    }
    if (cleanup.worklistIds.length) {
      await db.delete(radiologyWorklistTable).where(inArray(radiologyWorklistTable.id, cleanup.worklistIds));
    }
    if (cleanup.studyIds.length) {
      await db.delete(radiologyStudiesTable).where(inArray(radiologyStudiesTable.id, cleanup.studyIds));
    }
    if (cleanup.patientIds.length) {
      await db.delete(patientsTable).where(inArray(patientsTable.id, cleanup.patientIds));
    }
    for (const abs of cleanup.files) {
      await fs.rm(abs, { force: true });
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resolveComposerRuntime.mockResolvedValue({
      enabled: true,
      localAiEnabled: true,
      model: SETTINGS_MODEL,
      visionModel: SETTINGS_MODEL,
      url: "http://127.0.0.1:11434",
      endpoint: "http://127.0.0.1:11434/api/generate",
      numCtx: 8192,
      localOnly: true,
      fallbackModel: null,
    } as never);
    resolveTaskRoute.mockResolvedValue(null as never);
    resolveComposerProvider.mockReturnValue({ name: "ollama", compose: composeMock } as never);
    composeMock.mockResolvedValue(modelDraft("Modic type 1 change at L4-L5."));
  });

  /** One real worker run over the three selected images. */
  async function run(ids: number[], sessionModel = SESSION_MODEL) {
    const snapshot: ComposerInputSnapshot = parseComposerSnapshot({
      worklistId,
      studyId: worklistId,
      modality: "MR",
      region: "LS Spine",
      regions: ["LS Spine"],
      spineSegment: "lumbar",
      studyType: "MRI LS SPINE",
      reportTitle: "MRI LS SPINE",
      technique: "Multiplanar MRI lumbar spine.",
      findings: "Modic type 1 change at L4-L5.",
      impression: "",
      recommendation: "",
      observations: [],
      jobKindHint: "FULL_REPORT",
      aiMode: "SELECTED_IMAGES",
      sessionModel,
      // The caption travels in the snapshot because that is what the reporting
      // screen sends; the resolver takes ownership from the row, never from here.
      selectedKeyImages: ids.map((keyImageId) => ({
        keyImageId,
        caption: CAPTIONS[keyImageId] ?? "",
      })),
    });
    const [job] = await db
      .insert(aiReportComposeJobsTable)
      .values({
        worklistId,
        jobKind: "FULL_REPORT",
        status: "QUEUED",
        sourceReportRevision: "r1",
        sourceFindingsHash: "f1",
        sourceImpressionHash: "i1",
        sourceRecommendationHash: "rc1",
        inputHash: `in-${marker}`,
        inputSnapshotJson: JSON.stringify(snapshot),
        createdBy: marker,
      })
      .returning();
    cleanup.jobIds.push(job.id as number);

    const { processComposeJob } = await import("./jobService");
    await processComposeJob(job.id as number);

    const [row] = await db
      .select({
        status: aiReportComposeJobsTable.status,
        safeError: aiReportComposeJobsTable.safeError,
        model: aiReportComposeJobsTable.model,
        validationJson: aiReportComposeJobsTable.validationJson,
      })
      .from(aiReportComposeJobsTable)
      .where(eq(aiReportComposeJobsTable.id, job.id as number));
    const call = composeMock.mock.calls[0]?.[0] as
      | { model?: string; images?: unknown[]; userPrompt?: string }
      | undefined;
    return { row, call, provenance: provenanceOf(row.validationJson) };
  }

  it("sends the two readable pictures and records the third as not used", async () => {
    const { call, provenance } = await run([readableA, missingId, readableB]);

    // The pixels in front of the model: 2 of 3.
    expect(call?.images).toHaveLength(2);

    // And the row the review screen reads must say the same thing, or the panel
    // claims "3 images selected" over a draft built from two.
    expect(provenance?.imagesLoaded).toBe(2);
    expect(provenance?.skippedImages).toHaveLength(1);
    expect(provenance?.skippedImages?.[0]).toMatchObject({
      keyImageId: missingId,
      reason: "unreadable",
    });
    expect(provenance?.skippedImages?.[0]?.detail).toBeTruthy();
    // The selection the radiologist made is still recorded in full — the skip is
    // about what was used, not about rewriting what was asked for.
    expect(provenance?.selectedKeyImageIds).toEqual([readableA, missingId, readableB]);
  });

  it("describes only the images the model was given, and names the ones it was not", async () => {
    const { call, provenance } = await run([readableA, missingId, readableB]);
    const prompt = call?.userPrompt ?? "";

    // Two metadata rows, not three: a model told "3 images" and shown 2 answers
    // about the third from its imagination.
    expect(prompt).toContain("Sagittal T2 midline");
    expect(prompt).toContain("Axial T2 at L5-S1");
    expect(prompt).not.toContain("Axial T2 at L4-L5");

    // And the omission is stated to the model, so a finding missing from the
    // draft is not silently read as a finding missing from the patient.
    expect(prompt).toContain("NOT AVAILABLE TO YOU");
    expect(prompt).toContain(`keyImageId=${missingId}`);
    expect(provenance?.aiMode).toBe("SELECTED_IMAGES");
  });

  it("runs the images on the model named for this draft, not the one Settings holds", async () => {
    const { call, row, provenance } = await run([readableA, readableB]);

    // Before this change the Ollama image path discarded the session pick for
    // `runtime.visionModel`, so all three of these would read qwen3:14b while the
    // picker and the job row said gemma3 — one draft, two attributions.
    expect(call?.model).toBe(SESSION_MODEL);
    expect(provenance?.model).toBe(SESSION_MODEL);
    expect(row.model).toBe(SESSION_MODEL);
  });

  it("refuses, and says so per image, when nothing in the selection can be read", async () => {
    const { row, call } = await run([missingId]);

    expect(row.status).toBe("FAILED");
    expect(row.safeError).toBe("selected_images_unreadable");
    expect(composeMock).not.toHaveBeenCalled();
    expect(call).toBeUndefined();
  });
});

function provenanceOf(validationJson: string | null) {
  if (!validationJson) return null;
  try {
    const parsed = JSON.parse(validationJson) as {
      provenance?: {
        aiMode?: string;
        model?: string;
        imagesLoaded?: number;
        selectedKeyImageIds?: number[];
        skippedImages?: Array<{ keyImageId: number; reason: string; detail: string }>;
      };
    };
    return parsed.provenance ?? null;
  } catch {
    return null;
  }
}
