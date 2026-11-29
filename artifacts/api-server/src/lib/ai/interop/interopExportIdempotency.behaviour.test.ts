import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "@workspace/db";
import {
  radiologyWorklistTable,
  radiologyStudiesTable,
  featureFlagsTable,
  dicomSrDocumentsTable,
  dicomSrExportQueueTable,
} from "@workspace/db/schema";
import { desc, eq } from "drizzle-orm";
import { exportStructuredReport, getInteropStatus } from "./interopService";
import { makeAiShadowPipelineHandler } from "../shadowPipeline";
import { invalidateFeatureFlagCache } from "../../featureFlags";
import type { ShadowInferenceProvider } from "../shadowInference";
import type { RadiologyJobRow } from "../../radiologyJobs";
import { hasDatabaseUrl } from "../../../testSupport/apiTestApp";

const SUITE = hasDatabaseUrl() ? describe : describe.skip;

/**
 * What a repeated SR export press writes in the database.
 *
 * The pure `interopExportIdempotency` module says which row to reuse; these cases prove
 * the two things only a real Postgres can. First, that `content_json = …::jsonb` matches
 * the tree this code regenerates — a rule that never fires would be invisible in a unit
 * test and would leave the duplication exactly where it was. Second, that the advisory
 * lock makes two presses fired in the same tick write one row, where the measured
 * behaviour before the lock was two documents and two queue rows.
 *
 * The rows are the durable record of a send, and a send is what a DICOM C-STORE is made
 * from. Nothing in this repository drains the queue, and production holds 0 rows in it
 * (measured 2026-11-29), so the harm these cases prevent is one a future sender would
 * inherit — see the header of `interopExportIdempotency.ts` for all three measurements.
 */

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const SERIES = "1.2.840.idem.series.1";
const SOP = "1.2.840.idem.sop.1";
const SOP2 = "1.2.840.idem.sop.2";

const stamp = `${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
const uidLinked = `1.2.840.idem.linked.${stamp}`;
const uidUnlinked = `1.2.840.idem.unlinked.${stamp}`;
const uidRace = `1.2.840.idem.race.${stamp}`;
const uidTarget = `1.2.840.idem.target.${stamp}`;

/** radiology_studies.id per study, because the queue is keyed by numeric study id and
 *  counting the wrong study's rows would make every queue assertion pass by accident. */
const studyId = new Map<string, number>();

/** Presses this suite actually made, so the last case can state that the status panel
 *  counts reports rather than clicks without hard-coding a number that drifts. */
let presses = 0;
async function press(uid: string, actor?: { id: number; name: string }) {
  presses += 1;
  return exportStructuredReport(uid, actor);
}

function provider(studyUid: string, impression: string[], sopUid: string): ShadowInferenceProvider {
  return {
    name: `idem-${studyUid}`,
    async infer() {
      return {
        draft: {
          studyContext: { studyInstanceUid: studyUid, modality: "MR", imageCount: 1 },
          findings: [{
            key: "f0",
            text: "Brain parenchyma demonstrates normal signal intensity.",
            laterality: "none",
            // The gauntlet reads this array directly, so a stub provider must carry one.
            evidence: [{
              findingKey: "f0",
              evidenceType: "image",
              seriesInstanceUid: SERIES,
              sopInstanceUid: sopUid,
              confidence: 90,
            }],
          }],
          measurements: [],
          impression,
        },
        provenance: { modelVersion: "gemma3:12b", degraded: false, detail: "ok", attempts: 1 },
      };
    },
  };
}

async function runPipeline(
  studyUid: string,
  impression: string[],
  sopUid: string = SOP,
) {
  const handler = makeAiShadowPipelineHandler({
    listInstances: async () => [
      { seriesUid: SERIES, sopUid: sopUid, instanceNumber: 1, seriesNumber: 1 },
    ],
    renderAnchors: async () => [{ seriesUid: SERIES, sopUid: sopUid, frameNumber: 1, imageData: PIXEL }],
    provider: provider(studyUid, impression, sopUid),
  });
  return handler({
    id: 999710,
    payload: { studyInstanceUid: studyUid, modality: "MR", radiologyStudyId: null },
  } as unknown as RadiologyJobRow);
}

async function seed(studyUid: string, label: string, link: boolean) {
  await db.insert(radiologyWorklistTable).values({
    patientName: label,
    modality: "MR",
    studyDescription: "MRI BRAIN PLAIN",
    studyInstanceUID: studyUid,
    accessionNumber: `IDEM-${label}-${stamp}`,
    status: "STUDY_RECEIVED",
    aiDraftStatus: "NONE",
    dicomPatientId: label,
  });
  if (!link) return;
  const [rs] = await db
    .insert(radiologyStudiesTable)
    .values({
      accessionNumber: `IDEMACC-${label}-${stamp}`,
      patientId: 990001,
      testId: 990002,
      modality: "MR",
      studyInstanceUid: studyUid,
      status: "completed",
    })
    .returning({ id: radiologyStudiesTable.id });
  studyId.set(studyUid, rs.id);
}

async function docRows(studyUid: string) {
  return db
    .select({ id: dicomSrDocumentsTable.id, status: dicomSrDocumentsTable.status })
    .from(dicomSrDocumentsTable)
    .where(eq(dicomSrDocumentsTable.studyInstanceUid, studyUid))
    .orderBy(dicomSrDocumentsTable.id);
}

async function queueRows(studyUid: string) {
  return db
    .select({
      id: dicomSrExportQueueTable.id,
      exportStatus: dicomSrExportQueueTable.exportStatus,
    })
    .from(dicomSrExportQueueTable)
    .where(eq(dicomSrExportQueueTable.studyId, studyId.get(studyUid)!))
    .orderBy(dicomSrExportQueueTable.id);
}

SUITE("a repeated SR export press reuses what it already wrote", () => {
  beforeAll(async () => {
    await db
      .insert(featureFlagsTable)
      .values({ key: "ff_radiology_ai", enabled: true, description: "idem" })
      .onConflictDoUpdate({
        target: featureFlagsTable.key,
        set: { enabled: true, updatedAt: new Date() },
      });
    invalidateFeatureFlagCache();
    await seed(uidLinked, "IDEM^LINKED", true);
    await seed(uidUnlinked, "IDEM^UNLINKED", false);
    await seed(uidRace, "IDEM^RACE", true);
    await seed(uidTarget, "IDEM^TARGET", true);
    for (const uid of [uidLinked, uidUnlinked, uidRace, uidTarget]) {
      expect((await runPipeline(uid, ["Normal MRI of the brain."])).ok).toBe(true);
    }
  }, 180_000);

  afterAll(async () => {
    for (const id of studyId.values()) {
      await db
        .delete(dicomSrExportQueueTable)
        .where(eq(dicomSrExportQueueTable.studyId, id))
        .catch(() => {});
      await db.delete(radiologyStudiesTable).where(eq(radiologyStudiesTable.id, id)).catch(() => {});
    }
    for (const uid of [uidLinked, uidUnlinked, uidRace, uidTarget]) {
      await db
        .delete(dicomSrDocumentsTable)
        .where(eq(dicomSrDocumentsTable.studyInstanceUid, uid))
        .catch(() => {});
      await db
        .delete(radiologyWorklistTable)
        .where(eq(radiologyWorklistTable.studyInstanceUID, uid))
        .catch(() => {});
    }
  });

  it("presses three times and writes one document and one queue row", async () => {
    const first = await press(uidLinked, { id: 7, name: "dr" });
    expect(first.ok).toBe(true);
    expect(first.detail).toBe(
      `SR content from validated version v1 persisted (#${first.srDocumentId})`
      + ` and enqueued for DIMSE export (#${first.queueId})`,
    );
    const before = await docRows(uidLinked);

    const second = await press(uidLinked, { id: 7, name: "dr" });
    const third = await press(uidLinked, { id: 7, name: "dr" });

    expect(second.srDocumentId).toBe(first.srDocumentId);
    expect(second.queueId).toBe(first.queueId);
    expect(third.srDocumentId).toBe(first.srDocumentId);
    expect(await docRows(uidLinked)).toHaveLength(1);
    expect(await queueRows(uidLinked)).toHaveLength(1);
    // No new row was inserted at all, not merely net-zero: a re-press cannot have
    // written a row and deleted one elsewhere.
    expect(await docRows(uidLinked)).toEqual(before);
    expect(second.detail).toContain("is already persisted as document");
    expect(second.detail).toContain("already queued for DIMSE export as row");
    expect(second.detail).not.toMatch(/version v1 persisted \(/);
  });

  it("writes once even when two presses are in flight together", async () => {
    // Measured before the lock: this pair produced 2 documents and 2 queue rows, because
    // both calls read their candidate lists before either inserted.
    const both = await Promise.all([
      exportStructuredReport(uidRace, { id: 7, name: "dr" }),
      exportStructuredReport(uidRace, { id: 7, name: "dr" }),
    ]);
    expect(await docRows(uidRace)).toHaveLength(1);
    expect(await queueRows(uidRace)).toHaveLength(1);
    expect(new Set(both.map((b) => b.srDocumentId)).size).toBe(1);
    expect(new Set(both.map((b) => b.queueId)).size).toBe(1);
  });

  it("writes again when the report itself changed", async () => {
    const before = await docRows(uidLinked);
    // A genuinely different draft, not merely a different sentence: the lane no-ops on a
    // manifest whose inputHash it has already stored (shadowPipeline.ts:227-230, and
    // `input_hash` is UNIQUE), so re-running on the same films returns ok:true WITHOUT a
    // version 2. New images are what makes the report change in reality.
    const amended = await runPipeline(uidLinked, ["Normal MRI of the brain."], SOP2);
    expect(amended.ok).toBe(true);
    expect(amended.detail).not.toContain("no-op");

    const pressed = await press(uidLinked, { id: 7, name: "dr" });
    expect(pressed.detail).toContain("validated version v2 persisted");
    expect(pressed.srDocumentId).not.toBe(before[0].id);
    expect(await docRows(uidLinked)).toHaveLength(2);
    // v1's queue row was never delivered, so v2 adds a second pending push rather than
    // replacing it: the agent still owes one SR per distinct report.
    expect(await queueRows(uidLinked)).toHaveLength(2);
  });

  it("does not re-push content the agent already exported, and says so", async () => {
    const rows = await queueRows(uidLinked);
    const newest = rows[rows.length - 1];
    await db
      .update(dicomSrExportQueueTable)
      .set({ exportStatus: "exported" })
      .where(eq(dicomSrExportQueueTable.id, newest.id));

    const pressed = await press(uidLinked, { id: 7, name: "dr" });
    expect(pressed.queueId).toBe(newest.id);
    expect(pressed.detail).toContain(
      `already delivered to PACS as DIMSE queue row #${newest.id} (exported)`,
    );
    expect(pressed.detail).toContain("retry");
    expect(await queueRows(uidLinked)).toHaveLength(2);
  });

  it("queues a fresh attempt after the agent failed the row", async () => {
    const rows = await queueRows(uidLinked);
    const newest = rows[rows.length - 1];
    await db
      .update(dicomSrExportQueueTable)
      .set({ exportStatus: "failed", lastError: "agent refused" })
      .where(eq(dicomSrExportQueueTable.id, newest.id));
    const docsBefore = await docRows(uidLinked);

    const pressed = await press(uidLinked, { id: 7, name: "dr" });
    expect(pressed.detail).toMatch(/and enqueued for DIMSE export \(#\d+\)/);
    expect(pressed.queueId).not.toBe(newest.id);
    expect(await queueRows(uidLinked)).toHaveLength(3);
    // Only the delivery attempt is new: the identical document row was reused.
    expect(await docRows(uidLinked)).toEqual(docsBefore);
  });

  it("never reuses a row that is waiting on a different PACS destination", async () => {
    // This lane queues with no destination, which means the agent's default archive. A row
    // that has been retargeted at a second PACS is a different send: reusing it leaves the
    // study with an SR at HOPE_PACS_B and none at the default, while the operator's line
    // still reads "already queued". Content alone cannot tell those two apart.
    const first = await press(uidTarget, { id: 7, name: "dr" });
    expect(first.detail).toMatch(/and enqueued for DIMSE export \(#\d+\)/);
    const rows = await queueRows(uidTarget);
    expect(rows).toHaveLength(1);

    await db
      .update(dicomSrExportQueueTable)
      .set({ pacsDestinationAeTitle: "HOPE_PACS_B" })
      .where(eq(dicomSrExportQueueTable.id, rows[0].id));

    const second = await press(uidTarget, { id: 7, name: "dr" });
    const after = await queueRows(uidTarget);
    expect(after).toHaveLength(2);
    expect(second.queueId).not.toBe(rows[0].id);
    // Only the delivery attempt is new: the identical report is still one document.
    expect(second.srDocumentId).toBe(first.srDocumentId);
  });

  it("writes a new document when the previous attempt failed", async () => {
    const docs = await docRows(uidLinked);
    const newest = docs[docs.length - 1];
    await db
      .update(dicomSrDocumentsTable)
      .set({ status: "failed" })
      .where(eq(dicomSrDocumentsTable.id, newest.id));

    const pressed = await press(uidLinked, { id: 7, name: "dr" });
    expect(pressed.srDocumentId).not.toBe(newest.id);
    expect((await docRows(uidLinked)).length).toBe(docs.length + 1);
  });

  it("leaves the queue alone when the study has no linked radiology record", async () => {
    const first = await press(uidUnlinked, { id: 7, name: "dr" });
    expect(first.queueId).toBeUndefined();
    expect(first.detail).toContain("; no linked radiology study to enqueue DIMSE export");

    const second = await press(uidUnlinked, { id: 7, name: "dr" });
    expect(second.detail).toContain("is already persisted as document");
    expect(second.detail).toContain("; no linked radiology study to enqueue DIMSE export");
    expect(await docRows(uidUnlinked)).toHaveLength(1);
  });

  it("shows the operator one row per distinct report, not one per press", async () => {
    // `getInteropStatus` maps every row, so after this suite's presses the panel reads
    // the number of reports that exist rather than the number of times the button was
    // pressed — which is what it used to be.
    const docs = await docRows(uidLinked);
    const status = await getInteropStatus(uidLinked);
    const ascending = docs.map((d) => d.id).sort((a, b) => a - b);
    expect(status.structuredReports.length).toBe(docs.length);
    // Same rows in the panel as in the table — compared as a set, because the point of
    // this case is the COUNT, not the order.
    expect([...status.structuredReports.map((r) => r.id)].sort((a, b) => a - b)).toEqual(ascending);
    expect(presses).toBeGreaterThan(docs.length);
  });

  it("lists the panel newest-first, and the same way twice in a row", async () => {
    // Before this case the four status reads had no ORDER BY. Measured: one run returned
    // [247, 250, 249] and the next returned [247, 249, 250] for the same rows, so the
    // newest export could appear anywhere in the operator's list.
    const first = await getInteropStatus(uidLinked);
    const second = await getInteropStatus(uidLinked);
    const ids = first.structuredReports.map((r) => r.id);
    expect(ids.length).toBeGreaterThan(1);
    expect(second.structuredReports.map((r) => r.id)).toEqual(ids);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    for (const list of [first.pdfExports, first.mppsEvents, first.storageCommitments]) {
      expect(list.map((r) => r.id)).toEqual([...list.map((r) => r.id)].sort((a, b) => b - a));
    }
  });

  it("reuses the row a press wrote even when the actor differs", async () => {
    // requestedById/requestedByName are recorded on the row that was written first; a
    // second press by another staff member must not create a second DIMSE push. The
    // reuse is content-keyed, and the audit of who pressed is the queue card's row.
    const a = await press(uidRace, { id: 7, name: "dr" });
    const b = await press(uidRace, { id: 99, name: "admin" });
    expect(b.srDocumentId).toBe(a.srDocumentId);
    expect(await queueRows(uidRace)).toHaveLength(1);
  });

  it("matches a stored tree whose keys came out in a different order", async () => {
    // The rule compares jsonb structurally, not textually. A row written by an older
    // build (or a later one that assembles the tree in a different order) is the same
    // report and must not become a second DICOM push — and if the comparison were
    // string equality the rule would look alive in a unit test and never fire here.
    const [newest] = await db
      .select({
        reportId: dicomSrDocumentsTable.reportId,
        contentJson: dicomSrDocumentsTable.contentJson,
      })
      .from(dicomSrDocumentsTable)
      .where(eq(dicomSrDocumentsTable.studyInstanceUid, uidRace))
      .orderBy(desc(dicomSrDocumentsTable.id))
      .limit(1);
    const reordered = Object.fromEntries(Object.entries(newest.contentJson as object).reverse());
    expect(Object.keys(reordered)[0]).not.toBe(Object.keys(newest.contentJson as object)[0]);
    const [shuffled] = await db
      .insert(dicomSrDocumentsTable)
      .values({
        reportId: newest.reportId ?? null,
        studyInstanceUid: uidRace,
        templateId: "TID1500",
        contentJson: reordered as Record<string, unknown>,
        status: "pending",
      })
      .returning({ id: dicomSrDocumentsTable.id });

    const pressed = await press(uidRace, { id: 7, name: "dr" });
    expect(pressed.srDocumentId).toBe(shuffled.id);
    expect(pressed.detail).toContain("is already persisted as document");
    expect(await docRows(uidRace)).toHaveLength(2);
  });
});
