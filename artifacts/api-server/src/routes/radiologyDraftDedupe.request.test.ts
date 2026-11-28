/**
 * #68 — the server-side no-duplicate safety net on
 * POST /api/radiology/report-generator/save-draft, over real HTTP + Postgres.
 *
 * The workspace merge already collapses provably-identical sentences before it
 * sends, but the STORED draft must not depend on which client wrote it. The
 * route applies the shared contract (`@workspace/report-quality` dedupe):
 * only sentences whose normalized forms are IDENTICAL collapse, the first
 * occurrence is kept verbatim in order, and a block with no duplicate is
 * stored byte-for-byte as sent — layout included.
 *
 * The controls matter as much as the collapses: a grade pair ("Mild …" beside
 * "Moderate …") and a polarity pair ("No acute infarct." beside "Acute
 * infarct.") are NOT duplicates and must survive untouched — this layer is a
 * composition rule, never a clinical reasoner (B-02).
 *
 * Skipped without DATABASE_URL (see testSupport/apiTestApp.ts). Every fixture
 * row carries this file's own marker and is deleted by id in afterAll.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  patientsTable,
  portalSessionsTable,
  radiologyReportDraftsTable,
  radiologyWorklistTable,
  usersTable,
} from "@workspace/db/schema";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";

const dbReady = hasDatabaseUrl();
const marker = `draftdup-${randomUUID().slice(0, 8)}`;

describe.skipIf(!dbReady)("radiology draft no-duplicate safety net — request level", () => {
  let app: Express;
  let token = "";
  let userId = 0;
  let patientId = 0;

  const worklistIds: number[] = [];
  const draftIds: number[] = [];

  const saveDraft = (body: Record<string, unknown>) =>
    request(app)
      .post("/api/radiology/report-generator/save-draft")
      .set("Authorization", `Bearer ${token}`)
      .send(body);

  async function draftsRow(id: number) {
    const [row] = await db
      .select()
      .from(radiologyReportDraftsTable)
      .where(eq(radiologyReportDraftsTable.id, id))
      .limit(1);
    return row;
  }

  async function newWorklist(label: string): Promise<number> {
    const suffix = randomUUID().slice(0, 8);
    const [wl] = await db
      .insert(radiologyWorklistTable)
      .values({
        patientName: `Probe Dedupe ${marker}`,
        modality: "MR",
        studyDescription: "MRI Brain",
        studyInstanceUID: `1.2.840.draftdup.${marker}.${label}.${suffix}`,
        accessionNumber: `ACC-${marker}-${label}-${suffix}`,
        patientId,
        studyId: null,
        patientMatchStatus: "MATCHED",
        status: "STUDY_RECEIVED",
      })
      .returning();
    worklistIds.push(wl.id);
    return wl.id;
  }

  const baseBody = (wl: number) => ({
    studyId: wl,
    worklistId: wl,
    patientId,
    modality: "MRI",
    studyName: "MRI Brain",
  });

  beforeAll(async () => {
    app = await createTestApp();

    const [user] = await db
      .insert(usersTable)
      .values({
        name: `Dr. DraftDedupe ${marker}`,
        email: `${marker}@vitest.invalid`,
        username: marker,
        role: "radiologist",
        permissions: JSON.stringify(["/radiology", "/report-generator", "/reports"]),
        pin: "0000",
        isActive: true,
      })
      .returning();
    userId = user.id;
    token = `vitest-${marker}`;
    await db.insert(portalSessionsTable).values({
      token,
      scope: "staff",
      subjectId: user.id,
      subjectName: user.name,
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const [patient] = await db
      .insert(patientsTable)
      .values({
        patientId: `DUP-${marker}`,
        firstName: "Synthetic",
        lastName: `Dedupe ${marker}`,
        dateOfBirth: "1972-03-04",
        gender: "M",
        phone: "0000000000",
      })
      .returning();
    patientId = patient.id;
  }, 90_000);

  afterAll(async () => {
    if (draftIds.length) {
      await db
        .delete(radiologyReportDraftsTable)
        .where(inArray(radiologyReportDraftsTable.id, draftIds))
        .catch(() => {});
    }
    if (worklistIds.length) {
      const leftovers = await db
        .select({ id: radiologyReportDraftsTable.id })
        .from(radiologyReportDraftsTable)
        .where(inArray(radiologyReportDraftsTable.studyId, worklistIds));
      if (leftovers.length) {
        await db
          .delete(radiologyReportDraftsTable)
          .where(inArray(radiologyReportDraftsTable.id, leftovers.map((r) => r.id)))
          .catch(() => {});
      }
      await db
        .delete(radiologyWorklistTable)
        .where(inArray(radiologyWorklistTable.id, worklistIds))
        .catch(() => {});
    }
    if (patientId) {
      await db
        .delete(radiologyReportDraftsTable)
        .where(eq(radiologyReportDraftsTable.patientId, patientId))
        .catch(() => {});
      await db.delete(patientsTable).where(eq(patientsTable.id, patientId)).catch(() => {});
    }
    if (userId) {
      await db.delete(portalSessionsTable).where(eq(portalSessionsTable.subjectId, userId)).catch(() => {});
      await db.delete(usersTable).where(eq(usersTable.id, userId)).catch(() => {});
    }
  }, 90_000);

  it("D1: a duplicate sentence in rawFindings collapses on INSERT — first occurrence kept verbatim, order kept", async () => {
    const wl = await newWorklist("d1");
    const sent =
      `No acute infarct is identified (${marker}).\n` +
      "Ventricles are normal in size.\n" +
      `no acute infarct is identified (${marker})`; // same statement, case/punctuation variant
    const res = await saveDraft({ ...baseBody(wl), rawFindings: sent });
    expect(res.status, res.text).toBe(200);
    const draftId = (res.body as { draft: { id: number } }).draft.id;
    draftIds.push(draftId);

    const row = await draftsRow(draftId);
    expect(
      String(row!.rawFindings),
      `stored raw_findings=${JSON.stringify(row!.rawFindings)}`,
    ).toBe(`No acute infarct is identified (${marker}).\nVentricles are normal in size.`);
  });

  it("D2 control: a block with no duplicate is stored byte-for-byte, layout included", async () => {
    const wl = await newWorklist("d2");
    // Multi-line paragraph layout + trailing newline: nothing to collapse, so
    // nothing may be re-joined or trimmed.
    const sent =
      `Brain parenchyma shows normal signal. ${marker}\n\n` +
      "Ventricles and sulci are normal for age.\n";
    const res = await saveDraft({ ...baseBody(wl), rawFindings: sent });
    expect(res.status, res.text).toBe(200);
    const draftId = (res.body as { draft: { id: number } }).draft.id;
    draftIds.push(draftId);

    const row = await draftsRow(draftId);
    expect(String(row!.rawFindings)).toBe(sent);
  });

  it("D3: findingsSections collapses in BOTH section shapes and the derived Technique; passthrough keys survive", async () => {
    const wl = await newWorklist("d3");
    const dupLine = `Grey matter differentiation is normal (${marker}).`;
    const res = await saveDraft({
      ...baseBody(wl),
      technique:
        "MRI of the brain performed on a 1.5T scanner without contrast.\n" +
        "mri of the brain performed on a 1.5t scanner without contrast",
      findingsSections: {
        "Brain parenchyma": `${dupLine}\nGrey matter differentiation is normal (${marker})`,
        "Ventricles and sulci": {
          normal: false,
          text: `Mild prominence for age.\nMILD PROMINENCE FOR AGE`,
          customKey: `keep-${marker}`,
        },
      },
    });
    expect(res.status, res.text).toBe(200);
    const draftId = (res.body as { draft: { id: number } }).draft.id;
    draftIds.push(draftId);

    const row = await draftsRow(draftId);
    const sections = JSON.parse(String(row!.findingsSections)) as Record<string, unknown>;
    expect(sections["Brain parenchyma"]).toBe(dupLine);
    const structured = sections["Ventricles and sulci"] as { normal: boolean; text: string; customKey: string };
    expect(structured.text).toBe("Mild prominence for age.");
    expect(structured.normal).toBe(false);
    expect(structured.customKey).toBe(`keep-${marker}`);
    expect(sections.Technique).toBe("MRI of the brain performed on a 1.5T scanner without contrast.");
  });

  it("D4: the UPDATE leg dedupes too — an existing row saved with duplicate text stores the collapse", async () => {
    const wl = await newWorklist("d4");
    const first = await saveDraft({
      ...baseBody(wl),
      rawFindings: `Normal study (${marker}).`,
    });
    expect(first.status, first.text).toBe(200);
    const draftId = (first.body as { draft: { id: number } }).draft.id;
    draftIds.push(draftId);
    const revision = (first.body as { revision?: string }).revision;
    expect(typeof revision).toBe("string");

    const updated = await saveDraft({
      ...baseBody(wl),
      id: draftId,
      expectedRevision: revision,
      rawFindings: `Normal study (${marker}).\nNORMAL STUDY (${marker})`,
    });
    expect(updated.status, updated.text).toBe(200);

    const row = await draftsRow(draftId);
    expect(String(row!.rawFindings)).toBe(`Normal study (${marker}).`);
  });

  it("D5: the revision chain survives the collapse — re-saving the same duplicate text with the issued token stays 200 and the row stays stable", async () => {
    const wl = await newWorklist("d5");
    const dupText = `No haemorrhage is seen (${marker}).\nno haemorrhage is seen (${marker})`;
    const collapsed = `No haemorrhage is seen (${marker}).`;

    const first = await saveDraft({ ...baseBody(wl), rawFindings: dupText });
    expect(first.status, first.text).toBe(200);
    const draftId = (first.body as { draft: { id: number } }).draft.id;
    draftIds.push(draftId);
    let revision = (first.body as { revision?: string }).revision;
    expect(typeof revision).toBe("string");
    expect(String((await draftsRow(draftId))!.rawFindings)).toBe(collapsed);

    // Two more honest saves, each naming the token the SERVER last issued —
    // the client never has to know the stored text was collapsed.
    for (let i = 0; i < 2; i += 1) {
      const again = await saveDraft({
        ...baseBody(wl),
        id: draftId,
        expectedRevision: revision,
        rawFindings: dupText,
      });
      expect(again.status, `save ${i + 2}: ${again.text}`).toBe(200);
      revision = (again.body as { revision?: string }).revision;
      expect(typeof revision).toBe("string");
      expect(String((await draftsRow(draftId))!.rawFindings)).toBe(collapsed);
    }
  });

  it("D6 control: near-duplicates are NOT duplicates — grade and polarity pairs survive verbatim", async () => {
    const wl = await newWorklist("d6");
    const sent =
      `Mild canal stenosis. ${marker}\n` +
      "Moderate canal stenosis.\n" +
      "No acute infarct.\n" +
      "Acute infarct.";
    const res = await saveDraft({ ...baseBody(wl), rawFindings: sent });
    expect(res.status, res.text).toBe(200);
    const draftId = (res.body as { draft: { id: number } }).draft.id;
    draftIds.push(draftId);

    const row = await draftsRow(draftId);
    expect(
      String(row!.rawFindings),
      "the safety net must never decide between two clinical statements",
    ).toBe(sent);
  });
});