/**
 * The Header switch on the page the report is proofed on.
 *
 * "WHEN HEADER OFF SHOULD PRINT THE REPORT WITH HEADER BLANK, BECAUSE PREPRINTED
 * LETTER PAD WILL HAVE IT" — the clinic prints its radiology reports on an A4 pad
 * whose own CARE wordmark, address and phone line are already on the sheet, and
 * the Header switch says which paper is in that printer. The signed surfaces read
 * the answer out of their freeze row (signedPresentationFreeze); this is the other
 * half, where the choice is made: the DRAFT preview the radiologist looks at
 * before pressing Sign.
 *
 * On main before this rule the route answered OFF by writing `headerCfg.show =
 * false` — the template studio's layout switch — so the band collapsed instead of
 * emptying, and the patient row moved up into the pad's printed wordmark.
 * Measured in Chromium on the shipped CARE pad: the first ink of a Header-OFF
 * page sat at 15.3 mm from the sheet edge, and the pad's own wordmark runs from
 * 18.5 mm to 28.4 mm.
 *
 * Driven over HTTP, against a real Postgres, because the paper is applied by this
 * route and not by a helper: a unit test on `withLetterpadHeader` stays green
 * while the preview route goes back to clobbering the header of its own accord.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import { db } from "@workspace/db";
import { eq } from "drizzle-orm";
import {
  portalSessionsTable,
  radiologyReportDraftsTable,
  radiologyReportPreferencesTable,
  radiologyWorklistTable,
  usersTable,
} from "@workspace/db/schema";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";

const dbReady = hasDatabaseUrl();

describe.skipIf(!dbReady)("the pad's blank band on the draft print preview", () => {
  let app: Express;
  let token = "";
  let userId = 0;
  const worklistIds: number[] = [];
  const draftIds: number[] = [];

  beforeAll(async () => {
    app = await createTestApp();
    const marker = `padpaper-${randomUUID().slice(0, 8)}`;
    token = `padpaper-token-${randomUUID()}`;
    const [user] = await db
      .insert(usersTable)
      .values({
        name: `Pad Paper Tester ${marker}`,
        email: `${marker}@vitest.invalid`,
        username: marker,
        role: "admin",
        permissions: JSON.stringify(["/radiology", "/report-generator", "/reports"]),
        pin: "0000",
        isActive: true,
      })
      .returning();
    userId = user.id;
    await db.insert(portalSessionsTable).values({
      token,
      scope: "staff",
      subjectId: user.id,
      subjectName: user.name,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
  }, 120_000);

  afterAll(async () => {
    for (const id of draftIds) await db.delete(radiologyReportDraftsTable).where(eq(radiologyReportDraftsTable.id, id));
    for (const id of worklistIds) await db.delete(radiologyWorklistTable).where(eq(radiologyWorklistTable.id, id));
    await db.delete(radiologyReportPreferencesTable).where(eq(radiologyReportPreferencesTable.userId, userId));
    await db.delete(portalSessionsTable).where(eq(portalSessionsTable.token, token));
    await db.delete(usersTable).where(eq(usersTable.id, userId));
  });

  async function showLetterpadHeader(value: boolean | null) {
    if (value === null) {
      await db.delete(radiologyReportPreferencesTable).where(eq(radiologyReportPreferencesTable.userId, userId));
      return;
    }
    await db
      .insert(radiologyReportPreferencesTable)
      .values({ userId, showLetterpadHeader: value })
      .onConflictDoUpdate({ target: radiologyReportPreferencesTable.userId, set: { showLetterpadHeader: value } });
  }

  /** Render one draft preview on the CARE pad, as the Composer's preview tab does. */
  async function preview() {
    const tag = randomUUID().slice(0, 6).toUpperCase();
    const [wl] = await db
      .insert(radiologyWorklistTable)
      .values({
        patientName: `Pad Paper ${tag}`,
        age: "58 Y",
        sex: "M",
        modality: "MR",
        studyDescription: "MRI BRAIN PLAIN",
        studyDate: "2026-11-27",
        accessionNumber: `Acc${tag}`,
        patientMatchStatus: "MATCHED",
        matchScore: "GREEN",
        matchDecision: "PENDING",
        status: "STUDY_RECEIVED",
        studyId: null,
      })
      .returning();
    worklistIds.push(wl.id);

    const [draft] = await db
      .insert(radiologyReportDraftsTable)
      .values({
        status: "DRAFT",
        worklistId: wl.id,
        studyId: wl.id,
        patientId: null,
        modality: "MR",
        studyName: "MRI BRAIN PLAIN",
        clinicalHistory: "Headache for three months.",
        rawFindings: "No acute intracranial abnormality.",
        impression: JSON.stringify(["No acute intracranial abnormality."]),
      })
      .returning();
    draftIds.push(draft.id);

    const res = await request(app)
      .get(`/api/radiology/report-generator/drafts/${draft.id}/print-preview?template=care-classic`)
      .set("Authorization", `Bearer ${token}`);
    expect(res.status, "print-preview must render").toBe(200);

    // What the printer puts on the sheet, with the stylesheet cut off: both
    // `letterpad-bill` and `hdr-blank` also appear as CSS selectors in the pad's
    // own rules, so a containment test over the whole document can pass, or fail,
    // with no ink behind it.
    const page = String(res.text);
    const cut = page.indexOf("</style>");
    return cut < 0 ? page : page.slice(cut + "</style>".length);
  }

  const BLANK_BAND = '<div class="hdr hdr-blank"';
  const CLINIC_LETTERHEAD = "letterpad-bill";

  it("Header OFF leaves the band standing empty and puts no clinic ink in it", async () => {
    await showLetterpadHeader(false);
    const markup = await preview();
    expect(markup).toContain(BLANK_BAND);
    expect(markup, "the pad already prints the clinic's name and address").not.toContain(CLINIC_LETTERHEAD);
  });

  it("Header ON prints the clinic's letterhead, exactly as it did before", async () => {
    await showLetterpadHeader(true);
    const markup = await preview();
    expect(markup).not.toContain(BLANK_BAND);
    // The positive half, and the reason the test above is not satisfied by a page
    // that has no header at all: on plain A4 the software draws its own wordmark,
    // address and rule, which is what it is doing today.
    expect(markup).toContain(CLINIC_LETTERHEAD);
    expect(markup).toContain("hdr-rule");
  });

  it("an account that never opened the switch has no preference row, and prints the letterhead", async () => {
    // A missing row is not a decision. Nothing is invented for the radiologist who
    // has not been into the setting, so their preview stays the page it was.
    await showLetterpadHeader(null);
    const markup = await preview();
    expect(markup).not.toContain(BLANK_BAND);
    expect(markup).toContain(CLINIC_LETTERHEAD);
  });
});
