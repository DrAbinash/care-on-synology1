import { describe, it, expect, beforeAll } from "vitest";
import { db } from "@workspace/db";
import {
  radiologyWorklistTable,
  featureFlagsTable,
  aiShadowDraftsTable,
  dicomSrDocumentsTable,
  fhirExportLogTable,
} from "@workspace/db/schema";
import { eq, sql } from "drizzle-orm";
import {
  buildInteropReport,
  exportFhir,
  exportStructuredReport,
  listVersions,
  type InteropBuild,
} from "./interopService";
import { makeAiShadowPipelineHandler } from "../shadowPipeline";
import { draftCarriesContent } from "./interopExportGate";
import { invalidateFeatureFlagCache } from "../../featureFlags";
import type { ShadowInferenceProvider } from "../shadowInference";
import type { RadiologyJobRow } from "../../radiologyJobs";
import { hasDatabaseUrl } from "../../../testSupport/apiTestApp";

const SUITE = hasDatabaseUrl() ? describe : describe.skip;

/**
 * What the SR/FHIR export gate does with the rows the overnight lane really has.
 *
 * The gate used to ask one question — is `validated` true — and that column was
 * `BOOLEAN NOT NULL DEFAULT true` while the writer passed the literal `true`, so the
 * question had no answer in it. These cases run the gate over both shapes that
 * produced: a draft with a report in it, and a draft that claims validated while
 * carrying nothing. They also prove the two things a unit test of the pure function
 * cannot: the database stores `false` when a writer stays silent, and a refusal leaves
 * no SR document and no FHIR log behind.
 */

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const SERIES = "1.2.840.exportgate.series.1";
const SOP = "1.2.840.exportgate.sop.1";

const stamp = `${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
const uidReadable = `1.2.840.exportgate.readable.${stamp}`;
const uidEmpty = `1.2.840.exportgate.empty.${stamp}`;
const uidHistorical = `1.2.840.exportgate.historical.${stamp}`;
const uidSilent = `1.2.840.exportgate.silent.${stamp}`;
const uidFallback = `1.2.840.exportgate.fallback.${stamp}`;

/** Narrowed refusal: the union's false arm, so `reason` and `detail` are real strings. */
function refusal(built: InteropBuild) {
  if (built.exportable) {
    throw new Error(`expected the export to be refused, but it chose version ${built.version}`);
  }
  return built;
}

/** Narrowed acceptance, for the cases where the reason matters as much as the shape. */
function accepted(built: InteropBuild) {
  if (!built.exportable) {
    throw new Error(`expected the export to succeed, got ${built.reason}: ${built.detail}`);
  }
  return built;
}

function provider(studyUid: string, impression: string[]): ShadowInferenceProvider {
  return {
    name: `exportgate-${studyUid}`,
    async infer() {
      return {
        draft: {
          studyContext: { studyInstanceUid: studyUid, modality: "MR", imageCount: 1 },
          findings: impression.length
            ? [{
                key: "f0",
                text: "Brain parenchyma demonstrates normal signal intensity.",
                laterality: "none",
                // The gauntlet reads this array directly, so a stub provider must
                // carry one; the pipeline has no defence against a missing field.
                evidence: [{
                  findingKey: "f0",
                  evidenceType: "image",
                  seriesInstanceUid: SERIES,
                  sopInstanceUid: SOP,
                  confidence: 90,
                }],
              }]
            : [],
          measurements: [],
          impression,
        },
        provenance: { modelVersion: "gemma3:12b", degraded: false, detail: "ok", attempts: 1 },
      };
    },
  };
}

async function runPipeline(studyUid: string, impression: string[]) {
  const handler = makeAiShadowPipelineHandler({
    listInstances: async () => [
      { seriesUid: SERIES, sopUid: SOP, instanceNumber: 1, seriesNumber: 1 },
    ],
    renderAnchors: async () => [{ seriesUid: SERIES, sopUid: SOP, frameNumber: 1, imageData: PIXEL }],
    provider: provider(studyUid, impression),
  });
  return handler({
    id: 999610,
    payload: { studyInstanceUid: studyUid, modality: "MR", radiologyStudyId: null },
  } as unknown as RadiologyJobRow);
}

async function addWorklistRow(studyUid: string, label: string) {
  await db.insert(radiologyWorklistTable).values({
    patientName: label,
    modality: "MR",
    studyDescription: "MRI BRAIN PLAIN",
    studyInstanceUID: studyUid,
    accessionNumber: `GATE-${label}-${Date.now()}`,
    status: "STUDY_RECEIVED",
    aiDraftStatus: "NONE",
    dicomPatientId: label,
  });
}

type Seed = {
  manifestId: number;
  studySnapshotId: number;
  snapshotRevision: number | null;
  promptVersion: string | null;
};
let cachedSeed: Seed | null = null;

async function draftSeed(): Promise<Seed> {
  if (cachedSeed) return cachedSeed;
  const [row] = await db
    .select({
      manifestId: aiShadowDraftsTable.manifestId,
      studySnapshotId: aiShadowDraftsTable.studySnapshotId,
      snapshotRevision: aiShadowDraftsTable.snapshotRevision,
      promptVersion: aiShadowDraftsTable.promptVersion,
    })
    .from(aiShadowDraftsTable)
    .where(eq(aiShadowDraftsTable.studyInstanceUid, uidReadable))
    .limit(1);
  if (!row?.manifestId) throw new Error("the pipeline draft needed for the foreign keys is missing");
  cachedSeed = row;
  return row;
}

/**
 * A draft row in one of the two shapes this column can hold. `omitValidated` is a
 * writer that stays silent; `validated: true` with no content is what the old default
 * stored for every row that pre-dated a writer stating a verdict.
 */
async function insertDraft(opts: {
  studyUid: string;
  version?: number;
  validated?: boolean;
  omitValidated?: boolean;
  findings?: Array<{ key: string; text: string }>;
  impression?: string[];
}) {
  const s = await draftSeed();
  const findings = opts.findings ?? [];
  const base = {
    version: opts.version ?? 1,
    manifestId: s.manifestId,
    studySnapshotId: s.studySnapshotId,
    studyInstanceUid: opts.studyUid,
    snapshotRevision: s.snapshotRevision,
    promptVersion: s.promptVersion ?? "gate-test",
    source: "ai_shadow",
    draftJson: {
      studyContext: { studyInstanceUid: opts.studyUid, modality: "MR", imageCount: 1 },
      findings,
      measurements: [],
      impression: opts.impression ?? [],
    },
    findingCount: findings.length,
  };
  const values = opts.omitValidated ? base : { ...base, validated: opts.validated ?? false };
  const [row] = await db
    .insert(aiShadowDraftsTable)
    .values(values)
    .returning({ id: aiShadowDraftsTable.id, validated: aiShadowDraftsTable.validated, draftJson: aiShadowDraftsTable.draftJson });
  return row;
}

async function srDocumentCount(studyUid: string) {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(dicomSrDocumentsTable)
    .where(eq(dicomSrDocumentsTable.studyInstanceUid, studyUid));
  return r?.n ?? 0;
}

async function fhirLogCount(studyUid: string) {
  const [r] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(fhirExportLogTable)
    .where(eq(fhirExportLogTable.studyInstanceUid, studyUid));
  return r?.n ?? 0;
}

SUITE("the SR/FHIR export gate refuses what it cannot put in a report", () => {
  beforeAll(async () => {
    await db
      .insert(featureFlagsTable)
      .values({ key: "ff_radiology_ai", enabled: true, description: "export-gate" })
      .onConflictDoUpdate({ target: featureFlagsTable.key, set: { enabled: true, updatedAt: new Date() } });
    invalidateFeatureFlagCache();
    await addWorklistRow(uidReadable, "GATEREADY");
    await addWorklistRow(uidEmpty, "GATEEMPTY");
    const readable = await runPipeline(uidReadable, ["No acute intracranial abnormality."]);
    expect(readable.ok).toBe(true);
    const empty = await runPipeline(uidEmpty, []);
    expect(empty.ok).toBe(true);
  }, 180_000);

  it("stores false when a writer stays silent about validation", async () => {
    // The whole defect class in one line: with `DEFAULT true`, an omitted field claimed
    // an exportable, sign-out-able report nobody had attested to.
    const row = await insertDraft({ studyUid: uidSilent, omitValidated: true, impression: ["Normal MRI."] });
    expect(row.validated).toBe(false);

    const built = refusal(await buildInteropReport(uidSilent));
    expect(built.reason).toBe("NONE_VALIDATED");
    // The row DOES carry an impression, so a readability-only gate would have shipped
    // it: this case is refused by the attestation and by nothing else.
    expect(draftCarriesContent(row.draftJson)).toBe(true);
    expect(built.detail).toMatch(/none is validated/);
    expect(await srDocumentCount(uidSilent)).toBe(0);
  });

  it("asks the database what the column defaults to, not the schema file", async () => {
    // CI's database is built by scripts/apply-all-migrations.mjs and a dev database by
    // `pnpm db:push` from the Drizzle schema. If those two disagree about a gate, only
    // one of them is wrong at runtime and the suite cannot see which.
    const res = await db.execute(sql`
      select column_default as d from information_schema.columns
       where table_name = 'ai_shadow_drafts' and column_name = 'validated'
    `);
    const rows: Array<{ d?: string }> = Array.isArray(res)
      ? (res as Array<{ d?: string }>)
      : ((res as unknown as { rows?: Array<{ d?: string }> }).rows ?? []);
    expect(rows).toHaveLength(1);
    expect(String(rows[0].d)).toContain("false");
  });

  it("refuses the historical shape: validated, and nothing in it", async () => {
    await insertDraft({ studyUid: uidHistorical, validated: true });
    expect(refusal(await buildInteropReport(uidHistorical)).reason).toBe("NO_READABLE_TEXT");

    const sr = await exportStructuredReport(uidHistorical);
    expect(sr.ok).toBe(false);
    expect(sr.detail).toMatch(/no findings, no impression and no measurement/);
    expect(sr.detail).toMatch(/export refused/);
    // A refusal writes nothing: no SR document, and no FHIR log either.
    expect(await srDocumentCount(uidHistorical)).toBe(0);

    const fhir = await exportFhir(uidHistorical);
    expect(fhir.ok).toBe(false);
    expect(fhir.count).toBe(0);
    expect(await fhirLogCount(uidHistorical)).toBe(0);
  });

  it("refuses the pipeline's own empty draft", async () => {
    // Not a hand-built row: this runs the real pipeline against a stub provider that
    // says nothing, and the job still persists a draft and returns ok. Whatever the
    // writer sets the flag to, an export built from that row is an empty document.
    const [row] = await db
      .select({ validated: aiShadowDraftsTable.validated, findingCount: aiShadowDraftsTable.findingCount })
      .from(aiShadowDraftsTable)
      .where(eq(aiShadowDraftsTable.studyInstanceUid, uidEmpty))
      .limit(1);
    expect(
      row,
      "the pipeline still persists its empty draft: the gate judges it, the writer does not hide it",
    ).toBeTruthy();
    expect(row.findingCount).toBe(0);

    const built = refusal(await buildInteropReport(uidEmpty));
    expect(["NO_READABLE_TEXT", "NONE_VALIDATED"]).toContain(built.reason);
    expect(await srDocumentCount(uidEmpty)).toBe(0);
  });

  it("exports a validated draft that carries a report", async () => {
    const built = accepted(await buildInteropReport(uidReadable));
    expect(built.version).toBe(1);
    expect(built.skippedEmpty).toBe(0);
    expect(built.report.findings.length).toBeGreaterThan(0);

    const fhir = await exportFhir(uidReadable);
    expect(fhir.ok).toBe(true);
    expect(fhir.count).toBeGreaterThan(0);
    expect(fhir.detail).toMatch(/validated version v1/);
    expect(await fhirLogCount(uidReadable)).toBeGreaterThan(0);
  });

  it("exports the newest validated version that has content, and says it skipped", async () => {
    // v1 is the report, v2 is the failed regeneration. The old gate shipped v2 because
    // it read only the flag — an empty SR replacing a good one.
    await insertDraft({ studyUid: uidFallback, version: 1, validated: true, impression: ["Normal MRI of the brain."] });
    await insertDraft({ studyUid: uidFallback, version: 2, validated: true });

    const built = accepted(await buildInteropReport(uidFallback));
    expect(built.version).toBe(1);
    expect(built.skippedEmpty).toBe(1);

    const sr = await exportStructuredReport(uidFallback);
    expect(sr.ok).toBe(true);
    expect(sr.detail).toMatch(/validated version v1/);
    expect(sr.detail).toMatch(/skipped/);
    expect(await srDocumentCount(uidFallback)).toBe(1);
  });

  it("answers an explicit version request about that version only", async () => {
    // buildInteropReport(uid, 2) must not quietly substitute v1: the version-scoped
    // surface (compare, audit) would put a different report on the wire than the one
    // the caller named.
    const refused = refusal(await buildInteropReport(uidFallback, 2));
    expect(refused.reason).toBe("NO_READABLE_TEXT");
    expect(refused.detail).toMatch(/version 2/);

    expect(accepted(await buildInteropReport(uidFallback, 1)).version).toBe(1);

    // A version nobody drafted is answered with the count the study really has, not
    // the number of rows a narrower query happened to fetch.
    const missing = refusal(await buildInteropReport(uidFallback, 9));
    expect(missing.reason).toBe("NO_DRAFT");
    expect(missing.detail).toMatch(/2 version\(s\) exist/);
    expect(missing.detail).not.toMatch(/0 version\(s\) exist/);
  });

  it("does not hide a refused draft from the audit surfaces", async () => {
    // The gate guards exports, not visibility. If a refusal made the draft disappear, a
    // night that produced two empty drafts would look like a night that produced none —
    // which is the reading that hid the 100-day outage.
    const versions = await listVersions(uidFallback);
    expect(versions.map((v) => v.version).sort((a, b) => a - b)).toEqual([1, 2]);
  });
});
