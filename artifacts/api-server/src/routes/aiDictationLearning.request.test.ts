/**
 * Request-level: the dictation learner's routes (#82 round).
 *
 * A unit suite over `dictationLearn.ts` can prove which pairs are trustworthy.
 * It cannot prove any of the four things this feature actually depends on at
 * runtime:
 *
 *   1. that the audit and the delete doors are admin-only while the harvest is
 *      open to the staff who dictate — a permission mistake here is invisible in
 *      a pure test. The harvest is NOT open to every signed-in member of staff:
 *      `routes/index.ts:793` mounts /api/ai behind `requireStaffPermission("/radiology")`
 *      ahead of the router's own `requireStaffAuth`, so a receptionist is refused
 *      and a radiologist with the module passes. That ordering is asserted below
 *      rather than assumed, because nothing in this file's route definitions says it.
 *   2. that a pair really does move pending → active on its second sighting,
 *      through the real unique index (`lower(trim(misheard)), lower(trim(term))`)
 *      rather than a mocked lookup;
 *   3. that a pair an operator rejected is not silently re-activated by the next
 *      dictation that happens to produce it;
 *   4. that the SENTENCES never persist. The harvest is handed dictation from a
 *      real report, and the whole safety case for reading this table on every
 *      transcription is that it holds term pairs and nothing else. That is only
 *      worth believing if something reads the table back.
 *
 * So this runs the real router over a real PostgreSQL (`createTestApp`), and the
 * last test dumps every stored cell and asserts no word of the dictated sentence
 * survived anywhere.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { createTestApp, hasDatabaseUrl } from "../testSupport/apiTestApp";
import { db } from "@workspace/db";
import {
  portalSessionsTable, usersTable, pacsSettingsTable, voiceLearnedTermsTable,
} from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { loadActiveLearning } from "../lib/ai/dictationLearningStore";

describe.skipIf(!hasDatabaseUrl())("POST/GET/PATCH/DELETE /api/ai/dictation/learned*", () => {
  let app: Express;
  let adminToken = "";
  let staffToken = "";
  let frontDeskToken = "";
  let adminId = 0;
  let staffId = 0;
  let frontDeskId = 0;
  const marker = `vitest-dl-${randomUUID().slice(0, 8)}`;

  /** One dictated sentence and the version the radiologist kept. The context
   *  words are deliberate: they are what must NOT reach the table. */
  const shown = "The the cal sac is patent at L4-L5 in a patient with headache.";
  const kept = "The thecal sac is patent at L4-L5 in a patient with headache.";
  /** A pair the vocabulary lists do not recognise — stays a human decision. */
  const unknownShown = "There is polymicrogyra in the left frontal lobe.";
  const unknownKept = "There is polymicrogyria in the left frontal lobe.";
  /** Laterality inside the changed span: a change of finding, not of spelling. */
  const meaningShown = "There is a left frontal focal lesion.";
  const meaningKept = "There is a right frontal focal lesion.";

  beforeAll(async () => {
    app = await createTestApp();
    await db.delete(voiceLearnedTermsTable);

    const mkUser = async (role: string, permissions: string[]) => {
      const [user] = await db.insert(usersTable).values({
        name: `Vitest Dictation ${role} ${marker}`,
        email: `${marker}-${role}@vitest.invalid`,
        username: `${marker}-${role}`,
        role,
        permissions: JSON.stringify(permissions),
        pin: "0000",
        isActive: true,
      }).returning();
      const token = `vitest-dl-token-${randomUUID()}`;
      await db.insert(portalSessionsTable).values({
        token, scope: "staff", subjectId: user.id, subjectName: user.name,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      return { token, id: user.id };
    };
    // The reporting permission is what the /api/ai mount at routes/index.ts:793
    // asks for, so a radiologist fixture has to carry it — an empty list here is
    // a fixture defect, not a finding about the learner.
    const admin = await mkUser("admin", []);
    const staff = await mkUser("doctor", ["/radiology"]);
    const frontDesk = await mkUser("receptionist", []);
    adminToken = admin.token; adminId = admin.id;
    staffToken = staff.token; staffId = staff.id;
    frontDeskToken = frontDesk.token; frontDeskId = frontDesk.id;
  }, 180_000);

  afterAll(async () => {
    await db.delete(voiceLearnedTermsTable);
    await db.delete(pacsSettingsTable).where(eq(pacsSettingsTable.key, "voice_learn_enabled"));
    for (const token of [adminToken, staffToken, frontDeskToken]) {
      if (token) await db.delete(portalSessionsTable).where(eq(portalSessionsTable.token, token));
    }
    for (const id of [adminId, staffId, frontDeskId]) {
      if (id) await db.delete(usersTable).where(eq(usersTable.id, id));
    }
  }, 60_000);

  const harvest = (token: string, body: Record<string, unknown>) =>
    request(app).post("/api/ai/dictation/learning").set("Authorization", `Bearer ${token}`).send(body);
  const list = (token: string) =>
    request(app).get("/api/ai/dictation/learned").set("Authorization", `Bearer ${token}`);

  async function rows() {
    return db.select().from(voiceLearnedTermsTable).orderBy(voiceLearnedTermsTable.id);
  }

  it("refuses every door without a staff session", async () => {
    expect((await request(app).post("/api/ai/dictation/learning").send({ shownText: shown, keptText: kept })).status).toBe(401);
    expect((await request(app).get("/api/ai/dictation/learned")).status).toBe(401);
    expect((await request(app).post("/api/ai/dictation/learned/clear")).status).toBe(401);
  }, 60_000);

  it("harvests for the reporting team but keeps the list admin-only", async () => {
    // The mount gate, not this file's route list, decides this: staff without the
    // reporting permission never reach the harvest.
    expect((await harvest(frontDeskToken, { shownText: shown, keptText: kept })).status).toBe(403);
    expect((await harvest(staffToken, { shownText: shown, keptText: kept })).status).toBe(200);
    expect((await list(staffToken)).status).toBe(403);
    const row = (await rows())[0];
    expect((await request(app).patch(`/api/ai/dictation/learned/${row.id}`)
      .set("Authorization", `Bearer ${staffToken}`).send({ state: "active" })).status).toBe(403);
    expect((await request(app).delete(`/api/ai/dictation/learned/${row.id}`)
      .set("Authorization", `Bearer ${staffToken}`)).status).toBe(403);
    expect((await request(app).post("/api/ai/dictation/learned/clear")
      .set("Authorization", `Bearer ${staffToken}`)).status).toBe(403);
    expect((await request(app).post("/api/ai/dictation/learned/clear")
      .set("Authorization", `Bearer ${frontDeskToken}`)).status).toBe(403);
    await db.delete(voiceLearnedTermsTable);
  }, 60_000);

  it("answers a blank harvest with 400 and an oversized one with 413", async () => {
    expect((await harvest(staffToken, { shownText: "  ", keptText: kept })).status).toBe(400);
    expect((await harvest(staffToken, { keptText: kept })).status).toBe(400);
    expect((await harvest(staffToken, { shownText: kept, keptText: shown })).status).toBe(200);
    const long = "x ".repeat(6_000);
    const big = (await harvest(staffToken, { shownText: long, keptText: `${long} thecal` })).status;
    expect(big).toBe(413);
    await db.delete(voiceLearnedTermsTable);
  }, 60_000);

  it("stores a first sighting as pending, and activates it on the second", async () => {
    const first = await harvest(staffToken, { shownText: shown, keptText: kept });
    expect(first.status).toBe(200);
    expect(first.body.learnable).toBe(1);
    expect(first.body.activated).toEqual([]);
    let stored = await rows();
    expect(stored.length).toBe(1);
    expect(stored[0]).toMatchObject({ misheard: "the cal", term: "thecal", occurrences: 1, state: "pending" });

    const second = await harvest(staffToken, { shownText: shown, keptText: kept });
    expect(second.body.activated).toEqual([{ misheard: "the cal", term: "thecal" }]);
    stored = await rows();
    // The unique index folded it into the SAME row rather than adding a second.
    expect(stored.length).toBe(1);
    expect(stored[0]).toMatchObject({ occurrences: 2, state: "active" });

    const active = await loadActiveLearning();
    expect(active.terms).toContain("thecal");
    expect(active.pairs).toContainEqual({ misheard: "the cal", term: "thecal" });
  }, 60_000);

  it("holds an unrecognised term for one human press, and counts it without trusting it", async () => {
    await harvest(staffToken, { shownText: unknownShown, keptText: unknownKept });
    await harvest(staffToken, { shownText: unknownShown, keptText: unknownKept });
    const row = (await rows()).find((r) => r.term === "polymicrogyria");
    expect(row, "the pair was not stored at all").toBeTruthy();
    expect(row!.state).toBe("pending");
    expect(row!.occurrences).toBe(2);

    const approved = await request(app).patch(`/api/ai/dictation/learned/${row!.id}`)
      .set("Authorization", `Bearer ${adminToken}`).send({ state: "active" });
    expect(approved.status).toBe(200);
    expect(approved.body.term.state).toBe("active");

    const after = await rows();
    const decided = after.find((r) => r.id === row!.id)!;
    expect(decided.state).toBe("active");
    // Who pressed the button is recorded, from the session rather than the body.
    expect(decided.reviewedBy).toBe(adminId);
    expect(decided.reviewedAt).toBeTruthy();
    expect((await loadActiveLearning()).terms).toContain("polymicrogyria");
  }, 60_000);

  it("refuses to learn a change of laterality and stores nothing for it", async () => {
    const before = await rows();
    const res = await harvest(staffToken, { shownText: meaningShown, keptText: meaningKept });
    expect(res.status).toBe(200);
    expect(res.body.learnable).toBe(0);
    expect(res.body.pending).toBe(0);
    expect(res.body.refused.map((r: { reason: string }) => r.reason)).toContain("meaning_word");
    const after = await rows();
    expect(after.length).toBe(before.length);
  }, 60_000);

  it("keeps a rejection: an ignored pair is not re-activated by the next dictation", async () => {
    const row = (await rows()).find((r) => r.term === "thecal")!;
    const ignored = await request(app).patch(`/api/ai/dictation/learned/${row.id}`)
      .set("Authorization", `Bearer ${adminToken}`).send({ state: "rejected" });
    expect(ignored.status).toBe(200);

    await harvest(staffToken, { shownText: shown, keptText: kept });
    const again = (await rows()).find((r) => r.id === row.id)!;
    expect(again.state).toBe("rejected");
    expect(again.occurrences).toBe(row.occurrences + 1);
    expect((await loadActiveLearning()).terms).not.toContain("thecal");
  }, 60_000);

  it("rejects a state the schema does not allow and an id that does not exist", async () => {
    const row = (await rows())[0];
    expect((await request(app).patch(`/api/ai/dictation/learned/${row.id}`)
      .set("Authorization", `Bearer ${adminToken}`).send({ state: "definitely" })).status).toBe(400);
    expect((await request(app).patch("/api/ai/dictation/learned/99999999")
      .set("Authorization", `Bearer ${adminToken}`).send({ state: "active" })).status).toBe(404);
    expect((await request(app).delete("/api/ai/dictation/learned/99999999")
      .set("Authorization", `Bearer ${adminToken}`)).status).toBe(404);
  }, 60_000);

  it("stores term pairs and nothing else — no sentence, no study, no patient", async () => {
    const all = await rows();
    expect(all.length).toBeGreaterThan(0);
    const cells = all.flatMap((r) => [r.misheard, r.term]);
    for (const word of ["headache", "patient", "focal", "lesion", "L4-L5", "polymicrogyra in", "There is"]) {
      expect(cells.join(" | ").toLowerCase(), `the table kept the dictated word "${word}"`).not.toContain(word.toLowerCase());
    }
    // A pair is a few words. Anything with a sentence's worth of whitespace is
    // the defect, whatever the words happen to be.
    for (const cell of cells) {
      expect(cell.trim().split(/\s+/).length, cell).toBeLessThanOrEqual(3);
    }
    // And the row itself has nowhere else to put text: the declared columns are
    // the whole surface.
    expect(Object.keys(all[0]!).sort()).toEqual([
      "createdAt", "id", "lastSeenAt", "misheard", "occurrences", "reviewedAt", "reviewedBy", "state", "term", "updatedAt",
    ]);
  }, 60_000);

  it("stops harvesting when the clinic switches learning off", async () => {
    await db.delete(voiceLearnedTermsTable);
    await db.insert(pacsSettingsTable).values({ key: "voice_learn_enabled", value: "false", category: "voice", isSecret: false });

    const res = await harvest(staffToken, { shownText: shown, keptText: kept });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ learnable: 0, pending: 0 });
    expect(await rows()).toEqual([]);
    expect(await loadActiveLearning()).toEqual({ terms: [], pairs: [] });

    const listed = await list(adminToken);
    expect(listed.status).toBe(200);
    expect(listed.body.enabled).toBe(false);

    await db.delete(pacsSettingsTable).where(eq(pacsSettingsTable.key, "voice_learn_enabled"));
    expect((await list(adminToken)).body.enabled).toBe(true);
  }, 60_000);

  it("deletes one row and clears the list, both admin-only", async () => {
    await harvest(staffToken, { shownText: shown, keptText: kept });
    await harvest(staffToken, { shownText: unknownShown, keptText: unknownKept });
    const before = await rows();
    expect(before.length).toBe(2);

    const one = await request(app).delete(`/api/ai/dictation/learned/${before[0]!.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(one.status).toBe(200);
    expect((await rows()).length).toBe(1);

    const cleared = await request(app).post("/api/ai/dictation/learned/clear")
      .set("Authorization", `Bearer ${adminToken}`).send({});
    expect(cleared.status).toBe(200);
    expect(cleared.body.deleted).toBe(1);
    expect(await rows()).toEqual([]);
  }, 60_000);
});
