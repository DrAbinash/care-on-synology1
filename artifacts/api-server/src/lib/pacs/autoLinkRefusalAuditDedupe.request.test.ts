/**
 * The AUTO_LINK_REFUSED audit trail must not fill up with restatements.
 *
 * WHY THIS FILE EXISTS
 * Every caller of `autoLinkBilledStudyForWorklist` that gets a refusal writes one
 * audit row carrying the reason. That is the right product decision — it is what
 * made 420 unlinked CT rows explainable without a shell — but the nightly
 * reconciler and the manual verify press ask the same question again over the same
 * rows, so the trail grew by repetition rather than by news. Measured on
 * production 2026-11-26 14:17Z: 782 `AUTO_LINK_REFUSED` rows describe 347 distinct
 * (film, reason) stories, so 435 (56 %) restate one already on the trail; of the
 * reconciler's own 180 refusal rows, 179 repeat a refusal first written by a
 * different actor.
 *
 * So the suppression has to be narrow enough to keep the trail honest. The key is
 * (film, action, reason text) and nothing else, which is what these five
 * properties pin:
 *
 *   1. an unchanged refusal is filed once, however many later actors ask again;
 *   2. the row that stays is the FIRST one, with the first writer as its actor —
 *      a restatement must not rewrite who explained the film;
 *   3. a different film saying the identical words still gets its own row;
 *   4. a refusal whose REASON changed is new information and is still written;
 *   5. an audit row that merely carries the same text under a different action
 *      does not suppress anything.
 *
 * DATABASE_ONLY: skipped without DATABASE_URL, like every *.request.test.ts.
 * Orthanc is not involved: every path here reads and writes Postgres only.
 */
import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { db } from "@workspace/db";
import { radiologyAuditLogTable, radiologyWorklistTable } from "@workspace/db/schema";
import { asc, eq } from "drizzle-orm";
import { hasDatabaseUrl } from "../../testSupport/apiTestApp";
import { autoLinkBilledStudyForWorklist } from "./worklistBillingLink";

const dbAvailable = hasDatabaseUrl();
const RUN = randomUUID().slice(0, 8);

/**
 * A PACS arrival with no billed counterpart and no study date: lane 3 cannot run,
 * so the refusal reason is one of the three static strings in
 * `worklistBillingLink.ts` and is identical for every film built this way. That
 * determinism is the point — property 3 needs two films whose refusal rows carry
 * byte-identical text, and nothing here can depend on what else is in the
 * database.
 */
async function refusingFilm(tag: string, opts: { studyDate?: string } = {}) {
  const [row] = await db
    .insert(radiologyWorklistTable)
    .values({
      // Names are invented markers; no real patient is referred to by any row
      // this file writes.
      patientName: `Dedupe Marker ${RUN} ${tag}`,
      age: "41Y",
      sex: "F",
      modality: "CR",
      studyDescription: `CHEST PA ${RUN} ${tag}`,
      studyDate: opts.studyDate ?? "",
      accessionNumber: `ACC-DEDUPE-${RUN}-${tag}`,
      studyInstanceUID: `1.2.826.dedupe.${RUN}.${tag}`,
      status: "STUDY_RECEIVED",
    })
    .returning();
  return { worklistId: row.id };
}

async function audits(worklistId: number) {
  return db
    .select({
      id: radiologyAuditLogTable.id,
      action: radiologyAuditLogTable.action,
      actor: radiologyAuditLogTable.actor,
      details: radiologyAuditLogTable.details,
    })
    .from(radiologyAuditLogTable)
    .where(eq(radiologyAuditLogTable.worklistId, worklistId))
    .orderBy(asc(radiologyAuditLogTable.id));
}

async function teardown(f: { worklistId: number }) {
  await db.delete(radiologyAuditLogTable).where(eq(radiologyAuditLogTable.worklistId, f.worklistId)).catch(() => {});
  await db.delete(radiologyWorklistTable).where(eq(radiologyWorklistTable.id, f.worklistId)).catch(() => {});
}

describe.skipIf(!dbAvailable)("AUTO_LINK_REFUSED audit dedupe", () => {
  const made: { worklistId: number }[] = [];

  afterAll(async () => {
    for (const f of made) await teardown(f);
  });

  it("files an unchanged refusal once, across three different actors", async () => {
    const f = await refusingFilm("once");
    made.push(f);

    const intake = await autoLinkBilledStudyForWorklist(f.worklistId, "vitest:intake");
    expect(intake.linked).toBe(false);
    expect(intake.reason).toBeTruthy();

    // The nightly reconciler and a staff press: same film, same words, the two
    // callers that produced 179 + 142 restatements on production.
    const reconciler = await autoLinkBilledStudyForWorklist(f.worklistId, "bill-link-reconciler");
    const staff = await autoLinkBilledStudyForWorklist(f.worklistId, "vitest:staff");

    expect(reconciler.reason).toBe(intake.reason);
    expect(staff.reason).toBe(intake.reason);

    const rows = await audits(f.worklistId);
    expect(rows.length).toBe(1);
    expect(rows[0]!.action).toBe("AUTO_LINK_REFUSED");
    // Property 2: the surviving row is still attributed to whoever explained the
    // film first, not to whoever last asked.
    expect(rows[0]!.actor).toBe("vitest:intake");
    expect(JSON.parse(String(rows[0]!.details)).reason).toBe(intake.reason);
  });

  it("gives a second film its own row even when the reason text is identical", async () => {
    const a = await refusingFilm("film-a");
    const b = await refusingFilm("film-b");
    made.push(a, b);

    const first = await autoLinkBilledStudyForWorklist(a.worklistId, "vitest:intake");
    const second = await autoLinkBilledStudyForWorklist(b.worklistId, "pacs-intake");

    // The premise of this test: the two refusals really are the same words, so a
    // key that left the film out would swallow the second one.
    expect(second.reason).toBe(first.reason);
    expect(JSON.stringify({ reason: second.reason })).toBe(JSON.stringify({ reason: first.reason }));

    expect((await audits(a.worklistId)).length).toBe(1);
    expect((await audits(b.worklistId)).length).toBe(1);
  });

  it("still writes when the same film starts refusing for a different reason", async () => {
    const f = await refusingFilm("changed");
    made.push(f);

    const noDate = await autoLinkBilledStudyForWorklist(f.worklistId, "vitest:intake");
    expect((await audits(f.worklistId)).length).toBe(1);

    // Give the row a study date: lane 3 can now run, finds no bill that matches,
    // and refuses for a different reason. A dedupe keyed on the film alone would
    // file nothing here, and the trail would go silent on a story that moved.
    await db
      .update(radiologyWorklistTable)
      .set({ studyDate: "20260918" })
      .where(eq(radiologyWorklistTable.id, f.worklistId));

    const noMatch = await autoLinkBilledStudyForWorklist(f.worklistId, "bill-link-reconciler");
    expect(noMatch.linked).toBe(false);
    expect(noMatch.reason).not.toBe(noDate.reason);

    const afterChange = await audits(f.worklistId);
    expect(afterChange.length).toBe(2);
    expect(afterChange[0]!.actor).toBe("vitest:intake");
    expect(JSON.parse(String(afterChange[0]!.details)).reason).toBe(noDate.reason);
    expect(afterChange[1]!.actor).toBe("bill-link-reconciler");
    expect(JSON.parse(String(afterChange[1]!.details)).reason).toBe(noMatch.reason);

    // And the new reason is itself deduped from here on.
    await autoLinkBilledStudyForWorklist(f.worklistId, "vitest:staff");
    expect((await audits(f.worklistId)).length).toBe(2);
  });

  it("is not suppressed by an audit row that carries the same text under a different action", async () => {
    // A twin film supplies the reason text, so nothing here hardcodes a string that
    // a reword would silently invalidate: both films are built identically, so the
    // twin's refusal reason is the reason the real film is about to produce.
    const twin = await refusingFilm("other-action-twin");
    const f = await refusingFilm("other-action");
    made.push(twin, f);

    const twinRefusal = await autoLinkBilledStudyForWorklist(twin.worklistId, "vitest:twin");
    expect(twinRefusal.linked).toBe(false);

    // The matcher's own link row, written BEFORE the first refusal and carrying that
    // exact details text. Nothing in the product does this; it is here to prove the
    // dedupe read is filtered on the action. Drop the filter and this one row is
    // enough to silence the film forever — the failure mode this file guards against
    // in the other direction, a suppression that reaches past its own kind.
    await db.insert(radiologyAuditLogTable).values({
      worklistId: f.worklistId,
      action: "AUTO_LINK_BILLED",
      actor: "vitest:other-action",
      details: JSON.stringify({ reason: twinRefusal.reason }),
    });

    const refused = await autoLinkBilledStudyForWorklist(f.worklistId, "vitest:intake");
    expect(refused.linked).toBe(false);

    const rows = await audits(f.worklistId);
    expect(rows.length).toBe(2);
    expect(rows.map((r) => r.action)).toEqual(["AUTO_LINK_BILLED", "AUTO_LINK_REFUSED"]);

    // And the refusal it just filed is what suppresses the repeat from here on.
    await autoLinkBilledStudyForWorklist(f.worklistId, "bill-link-reconciler");
    expect((await audits(f.worklistId)).length).toBe(2);
  });
});
