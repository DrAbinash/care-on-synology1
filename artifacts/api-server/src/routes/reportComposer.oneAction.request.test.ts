/**
 * ONE AI ACTION, proven at the route that starts a draft.
 *
 * The reporting screen now has a single Generate button and CARE answers "what
 * kind of draft is this?" from the frozen snapshot. That answer is worth nothing
 * until something refuses a request it did not earn, because the alternative is
 * a browser-side opinion with no teeth: an automatic pass that carries pixels, a
 * draft invented over an empty report, or a clinic's switched-off switch ignored
 * by a workstation that cached it an hour ago.
 *
 * So this file reads the row the SERVICE wrote, not the status code alone:
 * `input_snapshot_json` is the freeze the worker will compose from, and it is the
 * only artefact that can prove what CARE decided rather than what the client
 * asked for.
 *
 * Every request here carries the same synthetic report: findings nobody wrote
 * about a patient who does not exist. No key image in these cases is real — which
 * is also the point of test 2: an automatic pass that was forced text-only never
 * reaches the code that would try to resolve the id, because the ids are cleared
 * before the freeze is stored.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";
import { db } from "@workspace/db";
import {
  aiReportComposeJobsTable,
  clinicSettingsTable,
  portalSessionsTable,
  radiologyWorklistTable,
  usersTable,
} from "@workspace/db/schema";
import { eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";

describe.skipIf(!hasDatabaseUrl())(
  "one AI action — who chose the mode, and who chose to ask",
  () => {
    let app: Express;
    let token = "";
    let userId = 0;
    let worklistId = 0;
    const marker = `vitest-oneaction-${randomUUID().slice(0, 8)}`;
    const jobIds: number[] = [];
    const clinicIds: number[] = [];

    /**
     * Prose the radiologist wrote, and nothing else.
     *
     * Each call gets its own sentence on purpose. The composer dedupes a double
     * submit on `(worklistId, reportRevision, inputHash, jobKind)` and `modeSource`
     * /`dispatch` are deliberately NOT part of `inputHash` (a draft already in the
     * queue must not turn STALE because a field like this arrived). So two cases
     * that send the same findings return the FIRST case's job id, and the freeze
     * this file reads would be some other request's decision — which is exactly how
     * the pair below first failed: a clean, correct `modeSource: "explicit"` from
     * the job before it. Unique clinical text keeps every assertion pointed at the
     * row its own request created, and `postJob` refuses to read a deduped one.
     */
    let caseSeq = 0;
    function withFindings(extra: Record<string, unknown> = {}) {
      caseSeq += 1;
      return {
        worklistId,
        studyId: null,
        modality: "MR",
        region: "LS_SPINE",
        technique: "MRI LS Spine",
        clinicalHistory: "",
        findings: `L4-L5 diffuse disc bulge, left paramedian, contacting the left L5 root. Case ${caseSeq}.`,
        impression: "",
        recommendation: "",
        observations: [],
        ...extra,
      };
    }

    /** A report nobody has written into yet. */
    function emptyReport(extra: Record<string, unknown> = {}) {
      caseSeq += 1;
      return withFindings({ findings: "", ...extra });
    }

    /**
     * The workspace's sentence key (`normalizeForDedupe` in
     * `diagnostic-erp/src/lib/reportFieldMerge.ts`), which is how the client keys
     * `fieldProvenanceSummary`. Re-implemented here on purpose rather than imported
     * from the rule under test: if the composer's own normalization were wrong, a
     * fixture built with that same wrong function would agree with it and the
     * request below would pass while production still refused real findings.
     */
    function sentenceKey(sentence: string): string {
      return sentence
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    }

    let templateSeq = 0;
    /**
     * The Findings and Impression boxes of a study nobody has written into, exactly
     * as the Complete-Normal format leaves them: template sentences, each attributed
     * in the workspace's own map to `template`. Punctuation and case vary per line
     * ("C2-C3: …") so the fixture exercises the keying rather than assuming it.
     *
     * One `( synthetic case N )` token keeps every case's `inputHash` distinct — the
     * dedupe rule documented on `withFindings` above.
     *
     * Passing `manualSentence` is the control: the identical template prose with one
     * line the radiologist typed, attributed to `manual`.
     */
    function templateOnlyReport(manualSentence?: string) {
      templateSeq += 1;
      const lines: string[] = [
        `Normal cervical lordosis is maintained (synthetic case ${templateSeq}).`,
        "C2-C3: No significant disc bulge or protrusion is seen.",
        "C3-C4: Neural foramina are patent bilaterally.",
        "Cervical facet joints are unremarkable.",
      ];
      const impression = `Normal MRI of the cervical spine (synthetic case ${templateSeq}).`;
      const findingsMap: Record<string, string[]> = {};
      for (const line of lines) findingsMap[sentenceKey(line)] = ["template"];
      if (manualSentence) {
        lines.push(manualSentence);
        findingsMap[sentenceKey(manualSentence)] = ["manual"];
      }
      return {
        ...withFindings(),
        findings: lines.join("\n"),
        impression,
        fieldProvenanceSummary: {
          findings: findingsMap,
          impression: { [sentenceKey(impression)]: ["template"] },
        },
      };
    }

    async function postJob(body: Record<string, unknown>) {
      const res = await request(app)
        .post("/api/radiology/report-composer/jobs")
        .set("Authorization", `Bearer ${token}`)
        .send(body);
      const jobId = (res.body as { jobId?: unknown }).jobId;
      if (typeof jobId === "number") jobIds.push(jobId);
      // Every case in this file asserts on the freeze ITS request wrote.
      if (res.status === 202) {
        expect(res.body, "request deduped onto an earlier job — give the case unique findings").not.toMatchObject({
          deduped: true,
        });
      }
      return res;
    }

    /** The freeze the worker will read — proof of what CARE decided. */
    async function storedSnapshot(jobId: number): Promise<Record<string, unknown>> {
      const [row] = await db
        .select({ snapshot: aiReportComposeJobsTable.inputSnapshotJson })
        .from(aiReportComposeJobsTable)
        .where(eq(aiReportComposeJobsTable.id, jobId));
      expect(row, `job ${jobId} has no stored snapshot`).toBeTruthy();
      return JSON.parse(row!.snapshot) as Record<string, unknown>;
    }

    async function jobsStarted(): Promise<number> {
      const rows = await db
        .select({ id: aiReportComposeJobsTable.id })
        .from(aiReportComposeJobsTable)
        .where(eq(aiReportComposeJobsTable.createdByStaffId, userId));
      return rows.length;
    }

    /**
     * Put OUR settings row at the head of the table, because `getComposerSettings`
     * reads the newest one. Returns its id so the test can retire it immediately
     * rather than leaving the clinic's switch set for every other suite in the
     * run — the columns a concurrent file does read (`background_enabled`,
     * `concurrency`, retention) arrive at the schema defaults, which are the same
     * values the seed migration gives a fresh install, so an inserted row changes
     * nothing except the flag under test.
     */
    async function setAutoCompose(on: boolean): Promise<number> {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const [row] = await db
          .insert(clinicSettingsTable)
          .values({ name: `${marker} settings`, reportComposerAutoCompose: on })
          .returning({ id: clinicSettingsTable.id });
        clinicIds.push(row.id);
        const [newest] = await db
          .select({ maxId: sql<number>`max(${clinicSettingsTable.id})` })
          .from(clinicSettingsTable);
        if (Number(newest?.maxId ?? 0) === row.id) return row.id;
        await db.delete(clinicSettingsTable).where(eq(clinicSettingsTable.id, row.id));
        clinicIds.pop();
      }
      throw new Error("clinic_settings kept gaining newer rows — auto compose is not testable here");
    }

    async function retire(rowId: number): Promise<void> {
      await db.delete(clinicSettingsTable).where(eq(clinicSettingsTable.id, rowId));
      const at = clinicIds.indexOf(rowId);
      if (at >= 0) clinicIds.splice(at, 1);
    }

    beforeAll(async () => {
      app = await createTestApp();
      token = `vitest-token-${randomUUID()}`;
      const [user] = await db
        .insert(usersTable)
        .values({
          name: `Vitest OneAction ${marker}`,
          email: `${marker}@vitest.invalid`,
          username: marker,
          role: "radiologist",
          // The composer mounts behind the radiology module, so a reader without
          // `/radiology` gets a 403 from the mount before any of this code runs —
          // which would prove nothing about the mode gate. Same actor shape as
          // `composePersistence.request.test.ts`.
          permissions: JSON.stringify(["/radiology", "ai_reporting.use"]),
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
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const [wl] = await db
        .insert(radiologyWorklistTable)
        .values({
          patientName: `Vitest OneAction ${marker}`,
          modality: "MR",
          studyDescription: "MRI LS Spine Plain",
          studyInstanceUID: `1.2.826.vitest.${marker}.oneaction`,
          accessionNumber: `ACC-ONEACTION-${marker}`,
          status: "STUDY_RECEIVED",
        })
        .returning();
      worklistId = wl.id;
    });

    afterAll(async () => {
      if (jobIds.length) {
        await db
          .delete(aiReportComposeJobsTable)
          .where(inArray(aiReportComposeJobsTable.id, jobIds))
          .catch(() => undefined);
      }
      if (clinicIds.length) {
        await db
          .delete(clinicSettingsTable)
          .where(inArray(clinicSettingsTable.id, clinicIds))
          .catch(() => undefined);
      }
      if (worklistId) {
        await db
          .delete(radiologyWorklistTable)
          .where(eq(radiologyWorklistTable.id, worklistId))
          .catch(() => undefined);
      }
      if (token) {
        await db.delete(portalSessionsTable).where(eq(portalSessionsTable.token, token)).catch(() => undefined);
      }
      if (userId) {
        await db.delete(usersTable).where(eq(usersTable.id, userId)).catch(() => undefined);
      }
    });

    it("refuses an automatic draft the clinic never switched on, and starts nothing", async () => {
      const off = await setAutoCompose(false);
      const before = await jobsStarted();
      const res = await postJob({ snapshot: withFindings(), jobKind: "FULL_REPORT", dispatch: "auto" });
      await retire(off);

      // 409, not 403: the clinician has the right to compose and does not have a
      // switch. A 403 would send them to ask an administrator for permission they
      // already have; the thing missing is the clinic's decision.
      expect(res.status).toBe(409);
      expect((res.body as { code?: string }).code).toBe("auto_not_enabled");
      // A refusal is only useful if it names the place to change, in words.
      expect((res.body as { error?: string }).error).toContain("AI Reporting Settings");
      expect(await jobsStarted(), "a refused enqueue must leave no job row").toBe(before);
    });

    it("reads the switch instead of assuming it: the same request is accepted once the clinic enables it", async () => {
      const on = await setAutoCompose(true);
      const res = await postJob({
        snapshot: withFindings({
          aiMode: "SELECTED_IMAGES",
          selectedKeyImages: [{ keyImageId: 999_999_999, caption: "Axial T2" }],
        }),
        jobKind: "FULL_REPORT",
        dispatch: "auto",
      });
      await retire(on);

      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const stored = await storedSnapshot((res.body as { jobId: number }).jobId);
      // THE PIXEL BAN. An unattended pass is forced text-only rather than merely
      // advised, so the key-image reference the client sent never reaches the
      // freeze — and therefore never reaches a provider. The id is deliberately
      // one that does not exist: if anything tried to resolve it, this test would
      // fail on the image-accounting path rather than here.
      expect(stored.aiMode).toBe("TEXT_ONLY");
      expect(stored.selectedKeyImages).toEqual([]);
      expect(stored.dispatch).toBe("auto");
    });

    it("keeps an automatic pass inside the whole-report decision", async () => {
      const on = await setAutoCompose(true);
      const res = await postJob({
        snapshot: withFindings(),
        jobKind: "IMPRESSION",
        dispatch: "auto",
      });
      await retire(on);

      expect(res.status).toBe(409);
      expect((res.body as { code?: string }).code).toBe("auto_not_applicable");
      expect((res.body as { error?: string }).error).toMatch(/whole-report/);
    });

    it("lets CARE's reading of the report replace the mode the browser claimed", async () => {
      // Same body twice, one hint apart. Without `modeSource` the claimed
      // SELECTED_IMAGES with an empty list is the request the client made, and the
      // long-standing refusal answers it. With the hint, the resolver reads the
      // frozen report — prose and no images — answers TEXT_ONLY, and the request
      // stands. The mode is the only difference, which is what makes the pair a
      // proof rather than a description.
      const control = await postJob({
        snapshot: withFindings({ aiMode: "SELECTED_IMAGES", selectedKeyImages: [] }),
        jobKind: "FULL_REPORT",
      });
      // 400 is this code's long-standing status and this test pins that it did NOT
      // move: the request itself is malformed (a mode was chosen that the study
      // cannot satisfy), unlike the AUTO refusals above, where a perfectly good
      // request met a clinic that has not decided yet.
      expect(control.status).toBe(400);
      expect((control.body as { code?: string }).code).toBe("selected_images_empty");

      const res = await postJob({
        snapshot: withFindings({ aiMode: "SELECTED_IMAGES", selectedKeyImages: [] }),
        jobKind: "FULL_REPORT",
        modeSource: "auto",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const stored = await storedSnapshot((res.body as { jobId: number }).jobId);
      expect(stored.aiMode).toBe("TEXT_ONLY");
      expect(stored.modeSource).toBe("auto");
      expect(stored.dispatch, "a button press is not a timer").toBe("manual");
    });

    it("refuses an automatic draft over an empty report, and names it", async () => {
      const before = await jobsStarted();
      const res = await postJob({
        snapshot: emptyReport(),
        jobKind: "FULL_REPORT",
        modeSource: "auto",
      });
      expect(res.status).toBe(409);
      expect((res.body as { code?: string }).code).toBe("nothing_to_compose");
      // The sentence has to tell a radiologist what to do, not that a validator
      // returned an enum.
      expect((res.body as { error?: string }).error).toMatch(/findings/);
      expect(await jobsStarted(), "a refused enqueue must leave no job row").toBe(before);
    });

    it("refuses a report whose prose is only the auto-inserted normal template", async () => {
      // The state the rule exists for, and the one a "the box is not empty" check
      // cannot see: opening a study with no report of record applies the
      // Complete-Normal format, so Findings is full of sentences and nobody has
      // written a word of it. Measured on a real open of a synthetic cervical MRI
      // in the isolated dev pair — 46 template sentences, 2 template Impression
      // sentences, 44 baseline rows, and the resolver answered `findings_only`.
      const before = await jobsStarted();
      const res = await postJob({
        snapshot: templateOnlyReport(),
        jobKind: "FULL_REPORT",
        modeSource: "auto",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect((res.body as { code?: string }).code).toBe("nothing_to_compose");
      // Told to a clinician looking at a full Findings box, "there are no findings"
      // reads as a malfunction. The refusal has to name the template as the author.
      expect((res.body as { error?: string }).error).toMatch(/normal template/i);
      expect(await jobsStarted(), "a refused enqueue must leave no job row").toBe(before);
    });

    it("composes the moment one sentence in that report is the radiologist's own", async () => {
      // The pair to the refusal above, and the test that keeps it honest: the same
      // template prose is accepted as soon as a hand-typed finding stands in the
      // attribution map beside it. A rule that refused both would not be judging
      // authorship, it would be judging the Complete-Normal format.
      const res = await postJob({
        snapshot: templateOnlyReport("There is a C5-C6 disc herniation compressing the right C6 root."),
        jobKind: "FULL_REPORT",
        modeSource: "auto",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const stored = await storedSnapshot((res.body as { jobId: number }).jobId);
      expect(stored.aiMode, "text carries this one; no images were chosen").toBe("TEXT_ONLY");
      expect(stored.fieldProvenanceSummary, "the worker re-derives the basis from this map").toBeTruthy();
    });

    it("accepts template-looking prose that carries no attribution at all", async () => {
      // The fail-open direction, pinned rather than asserted in a comment. A
      // snapshot with no `fieldProvenanceSummary` is an older workstation, a
      // hand-built request, or a hydrated draft whose provenance did not survive;
      // refusing those would silence the composer over findings a radiologist may
      // have typed himself, and the legacy enqueue contracts in
      // `composePersistence.request.test.ts` (23, 25) depend on the same reading.
      const res = await postJob({
        snapshot: withFindings({
          findings: "Normal lumbar lordosis is maintained.\nNo significant disc bulge or protrusion is seen.",
        }),
        jobKind: "FULL_REPORT",
        modeSource: "auto",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
    });

    it("leaves the explicit mode's legacy behaviour alone, because a hint nobody sent decides nothing", async () => {
      // The control pair to the test above, and the reason the refusal is gated on
      // who started the draft rather than on what the report contains. Composing
      // into an empty report is what this composer has always done on an explicit
      // request (`composePersistence.request.test.ts` 23 and 25 both enqueue
      // `findings: ""`); taking it away from a human, in the same PR that adds a
      // new path, is the kind of removal this brief forbids until the replacement
      // is verified.
      const res = await postJob({ snapshot: emptyReport(), jobKind: "FULL_REPORT" });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const stored = await storedSnapshot((res.body as { jobId: number }).jobId);
      expect(stored.modeSource, "an unlabelled request is a human's own choice").toBe("explicit");
      expect(stored.dispatch).toBe("manual");
    });

    it("records both answers on the freeze, so the audit row says who decided", async () => {
      // dispatch "auto" is the unattended pass, so it owes the clinic's consent
      // first (test 1); the switch stays on only for these two requests.
      const on = await setAutoCompose(true);
      const res = await postJob({
        snapshot: withFindings(),
        jobKind: "FULL_REPORT",
        modeSource: "auto",
        dispatch: "auto",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const stored = await storedSnapshot((res.body as { jobId: number }).jobId);
      expect(stored.modeSource).toBe("auto");
      expect(stored.dispatch).toBe("auto");
      await retire(on);
      // And the two hints cannot be smuggled in through the snapshot itself: the
      // client's copy is dropped and re-stamped, so a workstation cannot claim an
      // unattended pass (and the pixel-free forced mode that comes with it) on a
      // button press, or launder a timer as a human's choice, by editing the
      // object that carries the clinical text. The spoof therefore claims the
      // OPPOSITE of what the server stamps — a same-value control would pass even
      // if the re-stamping were deleted.
      const spoofed = await postJob({
        snapshot: withFindings({ modeSource: "auto", dispatch: "auto" }),
        jobKind: "FULL_REPORT",
      });
      expect(spoofed.status, JSON.stringify(spoofed.body)).toBe(202);
      const spoofedStored = await storedSnapshot((spoofed.body as { jobId: number }).jobId);
      expect(spoofedStored.modeSource, "the browser's label did not survive").toBe("explicit");
      expect(spoofedStored.dispatch).toBe("manual");
    });
  },
);
